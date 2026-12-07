import type { ParamValue } from "@/core/quality";
import type { ImageEncoder } from "../types";

/**
 * AVIF through libavif + libaom, compiled to WASM and packaged by jSquash.
 *
 * ## Why this does not simply call `@jsquash/avif/encode`
 *
 * It used to, and it failed on Android in a way it could not recover from.
 * The failure reports were "Encoding error." (jSquash's own message for
 * `avifEncoderWrite` returning anything but OK, which is what libaom does
 * when an allocation fails) and "Program terminated with exit(1)" (an
 * Emscripten `ExitStatus`: the WASM runtime itself shut down mid-encode).
 * Both came from 8-core Android phones. There is no canvas or
 * `ImageEncoder` AVIF path anywhere in this codebase, so both messages are
 * the WASM encoder's.
 *
 * jSquash's `encode` makes three choices that turn one bad encode into a dead
 * end:
 *
 * - It picks the multi-threaded build whenever wasm threads exist, which on
 *   this site is always, because it is served cross-origin isolated. That
 *   build starts one pthread worker per logical core and gives libaom the
 *   same number of encode threads, so an 8-core phone runs 9 workers with a
 *   shared heap that can grow to 2GB. The batch runner also converts up to
 *   `hardwareConcurrency - 1` files at once, each in its own worker, so a
 *   batch of AVIFs on that phone can mean 7 heaps and 56 encoder threads.
 *   That fits on a desktop. It does not fit on a phone.
 * - It caches one module instance for the life of the worker, with no way to
 *   discard it. After `exit(1)` that instance is in an undefined state, and
 *   after "Encoding error." its heap stays grown to the size that just ran
 *   out, so even a retry would start out short of memory.
 * - It cannot be told to use the single-threaded build.
 *
 * So this loads the two builds itself, through the same factories and the same
 * `initEmscriptenModule` jSquash uses, and owns the instances. The
 * multi-threaded build is still tried first where it can run, because it is
 * several times faster on the machines it suits. If it fails, its pthread
 * workers are terminated and the instance dropped, then the image is encoded
 * once more with the single-threaded build at a faster speed setting: one
 * thread's working set instead of eight, and less search per block. The
 * person is told, because a faster speed compresses slightly less.
 *
 * Downscaling was considered as a third attempt and rejected: the failing
 * inputs were 270-730KB images, which is not a size problem, and quietly
 * handing back a smaller picture than the one supplied is worse than a clear
 * failure.
 */

/** The options jSquash's `EncodeOptions` exposes that this tool sets. */
type AvifOptions = {
	quality: number;
	speed: number;
	subsample: number;
	lossless: boolean;
};

/**
 * The parts of an Emscripten AVIF module this file touches. `PThread` exists
 * only on the multi-threaded build, which exports it for its worker script.
 */
type AvifModule = {
	encode(
		data: BufferSource,
		width: number,
		height: number,
		options: Record<string, number | boolean>,
	): Uint8Array | null;
	PThread?: { terminateAllThreads(): void };
};

type AvifModuleFactory = (
	options?: Record<string, unknown>,
) => Promise<unknown>;

type Build = "threaded" | "single";

/**
 * The speed used for the retry. libaom's speed runs 0 (slowest, smallest) to
 * 10 (fastest). Two steps faster, but never below 8, cuts the encoder's search
 * and its per-frame working state enough to matter, while staying well clear
 * of the blockiness speed 10 adds on photographs.
 */
export function avifRetrySpeed(speed: number): number {
	return Math.min(10, Math.max(8, Math.round(speed) + 2));
}

const instances: Partial<Record<Build, Promise<AvifModule>>> = {};

/**
 * Set once an encode has needed the fallback. The pipeline runs every job in a
 * fresh worker, so this lasts exactly one job: a target-size search makes up
 * to seven encodes of one image, and after the first fallback the rest go
 * straight to the configuration that worked, which is also the one the notice
 * described.
 */
let degraded = false;

/**
 * Whether the multi-threaded build can run here. Mirrors what jSquash checks
 * through `wasm-feature-detect`: shared memory is only exposed to
 * cross-origin isolated pages. The `Worker` check is one jSquash lacks; the
 * pthreads are workers started from inside this worker, and a browser without
 * nested workers would fail every encode before falling back.
 */
function threadsAvailable(): boolean {
	return (
		(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ===
			true &&
		typeof SharedArrayBuffer === "function" &&
		typeof Worker === "function"
	);
}

async function loadFactory(build: Build): Promise<AvifModuleFactory> {
	// Dynamic imports: the codec is several MB of WASM per build and must only
	// download when a conversion actually needs it, and then only the build
	// that will run.
	const codec =
		build === "threaded"
			? await import("@jsquash/avif/codec/enc/avif_enc_mt.js")
			: await import("@jsquash/avif/codec/enc/avif_enc.js");
	return codec.default as unknown as AvifModuleFactory;
}

function instance(build: Build): Promise<AvifModule> {
	let pending = instances[build];
	if (!pending) {
		pending = (async () => {
			const [factory, { initEmscriptenModule }] = await Promise.all([
				loadFactory(build),
				import("@jsquash/avif/utils.js"),
			]);
			return (await initEmscriptenModule(
				factory as never,
			)) as unknown as AvifModule;
		})();
		instances[build] = pending;
	}
	return pending;
}

/**
 * Throws an instance away so the next encode starts from a fresh one. The
 * multi-threaded build's pthread workers each hold a reference to its shared
 * heap, so the heap cannot be reclaimed until they are terminated.
 */
async function discard(build: Build): Promise<void> {
	const pending = instances[build];
	delete instances[build];
	if (!pending) return;
	try {
		(await pending).PThread?.terminateAllThreads();
	} catch {
		// It never loaded, or it is already torn down. Either way it is gone.
	}
}

async function encodeWith(
	build: Build,
	image: ImageData,
	options: AvifOptions,
): Promise<ArrayBuffer> {
	const [module, { defaultOptions }] = await Promise.all([
		instance(build),
		import("@jsquash/avif/meta.js"),
	]);

	// The same option handling as jSquash's `encode`: its defaults for
	// everything this tool does not set, and lossless forcing
	// quality=100/qualityAlpha=-1/subsample=3 (4:4:4), which is how jSquash
	// defines it. AVIF lossless is genuinely reversible for standard 8-bit
	// RGBA, which is what this pipeline always hands it.
	const merged: Record<string, number | boolean> = {
		...(defaultOptions as unknown as Record<string, number | boolean>),
		...options,
		bitDepth: 8,
	};
	if (options.lossless) {
		merged.quality = 100;
		merged.qualityAlpha = -1;
		merged.subsample = 3;
	}

	// The view's own window, not its whole buffer: `ImageData.data` is not
	// guaranteed to start at offset 0 of the buffer behind it.
	const pixels = new Uint8Array(
		image.data.buffer,
		image.data.byteOffset,
		image.data.byteLength,
	);
	const output = module.encode(pixels, image.width, image.height, merged);
	if (!output) {
		throw new Error("libavif could not encode the image.");
	}
	// Embind copies the result out of the WASM heap into its own buffer, but
	// slice if it ever stops doing so rather than hand back the heap.
	if (
		output.byteOffset === 0 &&
		output.byteLength === output.buffer.byteLength
	) {
		return output.buffer as ArrayBuffer;
	}
	return output.slice().buffer;
}

/**
 * The text of whatever the encoder threw. Emscripten's `ExitStatus` is not an
 * `Error`, only an object with a `message`.
 */
function reason(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	if (error && typeof error === "object" && "message" in error) {
		const message = (error as { message: unknown }).message;
		if (typeof message === "string" && message) return message;
	}
	if (typeof error === "string" && error) return error;
	return String(error);
}

function trimStop(text: string): string {
	return text.replace(/\.+$/, "");
}

function resolveOptions(params: Record<string, ParamValue>): AvifOptions {
	const qualityValue = params.quality;
	const speedValue = params.speed;
	const subsampleValue = params.subsample;
	const losslessValue = params.lossless;
	return {
		quality: typeof qualityValue === "number" ? qualityValue : 50,
		speed: typeof speedValue === "number" ? speedValue : 6,
		// 1 = 4:2:0, 3 = 4:4:4 — jSquash's own `EncodeOptions.subsample`
		// values, passed through as-is rather than relabelled.
		subsample: typeof subsampleValue === "number" ? subsampleValue : 1,
		lossless: typeof losslessValue === "boolean" ? losslessValue : false,
	};
}

export const avifEncoder: ImageEncoder = {
	id: "avif",
	mime: "image/avif",

	async probe() {
		return typeof WebAssembly === "object";
	},

	async encode(
		image: ImageData,
		params: Record<string, ParamValue>,
		onNotice?: (message: string) => void,
	): Promise<ArrayBuffer> {
		const options = resolveOptions(params);
		const retryOptions = {
			...options,
			speed: avifRetrySpeed(options.speed),
		};

		if (degraded) {
			try {
				return await encodeWith("single", image, retryOptions);
			} catch (error) {
				await discard("single");
				throw new Error(
					`AVIF encoding failed on this device, even single-threaded at speed ${retryOptions.speed}. This usually means the browser ran out of memory for the encoder. Try converting fewer images at once, or a smaller image. (Encoder: ${trimStop(reason(error))}.)`,
				);
			}
		}

		const firstBuild: Build = threadsAvailable() ? "threaded" : "single";
		let firstError: unknown;
		try {
			return await encodeWith(firstBuild, image, options);
		} catch (error) {
			firstError = error;
		}

		// Whatever state the failed instance is in, nothing more runs on it.
		await discard(firstBuild);
		degraded = true;

		try {
			const output = await encodeWith("single", image, retryOptions);
			const how =
				firstBuild === "threaded"
					? "The multi-threaded AVIF encoder failed on this device, so the image was encoded again single-threaded"
					: "The AVIF encoder failed on the first attempt, so the image was encoded again";
			const speedChange =
				retryOptions.speed !== options.speed
					? ` at speed ${retryOptions.speed} instead of ${options.speed}. The quality setting is unchanged, but a faster speed compresses less thoroughly, so the file may be a little larger than usual.`
					: ". Settings are unchanged.";
			onNotice?.(`${how}${speedChange}`);
			return output;
		} catch (secondError) {
			await discard("single");
			const first =
				firstBuild === "threaded"
					? "with the multi-threaded encoder"
					: "on the first attempt";
			throw new Error(
				`AVIF encoding failed on this device ${first}, and again single-threaded at speed ${retryOptions.speed}. This usually means the browser ran out of memory for the encoder. Try converting fewer images at once, or a smaller image. (Encoder: ${trimStop(reason(firstError))}; then ${trimStop(reason(secondError))}.)`,
			);
		}
	},
};
