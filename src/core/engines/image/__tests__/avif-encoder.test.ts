import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorCodeOf } from "@/core/pipeline/input-error";

/**
 * The AVIF encoder's recovery path, with the WASM builds replaced by scripted
 * fakes. The failures being reproduced came from Android phones: the
 * multi-threaded build either returned null ("Encoding error.") or shut the
 * runtime down ("Program terminated with exit(1)"), and the encoder had no
 * second attempt. Real WASM cannot be made to run out of memory on cue, so
 * the fakes fail on cue instead.
 */

type Behaviour = (options: Record<string, unknown>) => Uint8Array | null;
type FakeModule = {
	build: "threaded" | "single";
	encode: ReturnType<typeof vi.fn>;
	PThread?: { terminateAllThreads: ReturnType<typeof vi.fn> };
};

const fakes = vi.hoisted(() => {
	const created: FakeModule[] = [];
	const script: Record<"threaded" | "single", Behaviour[]> = {
		threaded: [],
		single: [],
	};
	function factory(build: "threaded" | "single") {
		return async () => {
			const module: FakeModule = {
				build,
				encode: vi.fn(
					(
						_data: Uint8Array,
						_width: number,
						_height: number,
						options: Record<string, unknown>,
					) => {
						const next = script[build].shift();
						if (!next) throw new Error(`unscripted ${build} encode`);
						return next(options);
					},
				),
				PThread:
					build === "threaded" ? { terminateAllThreads: vi.fn() } : undefined,
			};
			created.push(module);
			return module;
		};
	}
	return {
		created,
		script,
		threaded: factory("threaded"),
		single: factory("single"),
	};
});

vi.mock("@jsquash/avif/codec/enc/avif_enc_mt.js", () => ({
	default: fakes.threaded,
}));
vi.mock("@jsquash/avif/codec/enc/avif_enc.js", () => ({
	default: fakes.single,
}));
vi.mock("@jsquash/avif/utils.js", () => ({
	initEmscriptenModule: (factory: (options: object) => Promise<unknown>) =>
		factory({ noInitialRun: true }),
}));

const image = {
	width: 2,
	height: 1,
	data: new Uint8ClampedArray(8),
	colorSpace: "srgb",
} as ImageData;

// Emscripten's `ExitStatus` is a plain object, not an `Error`.
const exitStatus = {
	name: "ExitStatus",
	message: "Program terminated with exit(1)",
	status: 1,
};

const fail: Behaviour = () => {
	throw exitStatus;
};
const returnNull: Behaviour = () => null;
const succeed: Behaviour = () => new Uint8Array([1, 2, 3]);

const EMOJI = /\p{Extended_Pictographic}/u;

async function freshEncoder() {
	// Module state (cached instances, the degraded flag) lives for one
	// worker, which is one job; a fresh import is a fresh worker.
	vi.resetModules();
	return (await import("../encoders/avif")).avifEncoder;
}

function withThreads() {
	vi.stubGlobal("crossOriginIsolated", true);
	vi.stubGlobal("Worker", class {});
}

function encodedBy(build: "threaded" | "single") {
	return fakes.created
		.filter((module) => module.build === build)
		.flatMap((module) => module.encode.mock.calls);
}

beforeEach(() => {
	fakes.created.length = 0;
	fakes.script.threaded.length = 0;
	fakes.script.single.length = 0;
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("avifEncoder recovery", () => {
	it("retries single-threaded at a faster speed when the multi-threaded build exits", async () => {
		withThreads();
		fakes.script.threaded.push(fail);
		fakes.script.single.push(succeed);
		const encoder = await freshEncoder();
		const notices: string[] = [];

		const output = await encoder.encode(
			image,
			{ quality: 50, speed: 6, subsample: 1 },
			(message) => notices.push(message),
		);

		expect(Array.from(new Uint8Array(output))).toEqual([1, 2, 3]);
		expect(encodedBy("threaded")).toHaveLength(1);
		expect(encodedBy("single")).toHaveLength(1);
		const retryOptions = encodedBy("single")[0]?.[3];
		expect(retryOptions).toMatchObject({ quality: 50, speed: 8, subsample: 1 });

		// The dead instance's pthreads are torn down so its heap can go.
		const threaded = fakes.created.find((m) => m.build === "threaded");
		expect(threaded?.PThread?.terminateAllThreads).toHaveBeenCalledTimes(1);

		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("single-threaded");
		expect(notices[0]).toContain("speed 8 instead of 6");
		expect(notices[0]).not.toMatch(EMOJI);
	});

	it("treats a null result (jSquash's 'Encoding error.') the same way", async () => {
		withThreads();
		fakes.script.threaded.push(returnNull);
		fakes.script.single.push(succeed);
		const encoder = await freshEncoder();

		const output = await encoder.encode(image, { speed: 4 });

		expect(output.byteLength).toBe(3);
		expect(encodedBy("single")[0]?.[3]).toMatchObject({ speed: 8 });
	});

	it("without wasm threads, retries on a fresh single-threaded instance", async () => {
		fakes.script.single.push(fail, succeed);
		const encoder = await freshEncoder();

		await encoder.encode(image, { speed: 7 });

		expect(fakes.created.map((m) => m.build)).toEqual(["single", "single"]);
		expect(encodedBy("single")[1]?.[3]).toMatchObject({ speed: 9 });
	});

	it("sticks to the fallback for the rest of the job and says so only once", async () => {
		withThreads();
		fakes.script.threaded.push(fail);
		fakes.script.single.push(succeed, succeed);
		const encoder = await freshEncoder();
		const onNotice = vi.fn();

		await encoder.encode(image, { speed: 6 }, onNotice);
		await encoder.encode(image, { speed: 6, quality: 40 }, onNotice);

		expect(encodedBy("threaded")).toHaveLength(1);
		expect(encodedBy("single")).toHaveLength(2);
		expect(encodedBy("single")[1]?.[3]).toMatchObject({
			speed: 8,
			quality: 40,
		});
		expect(onNotice).toHaveBeenCalledTimes(1);
	});

	it("surfaces a plain engine error naming both attempts when the retry fails too", async () => {
		withThreads();
		fakes.script.threaded.push(fail);
		fakes.script.single.push(returnNull);
		const encoder = await freshEncoder();

		const error = await encoder.encode(image, { speed: 6 }).then(
			() => {
				throw new Error("expected the encode to fail");
			},
			(caught: unknown) => caught,
		);

		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain(
			"AVIF encoding failed on this device with the multi-threaded encoder, and again single-threaded at speed 8.",
		);
		expect(message).toContain("Program terminated with exit(1)");
		expect(message).toContain("libavif could not encode the image");
		expect(message).not.toMatch(EMOJI);
		// An encoder failure, not a bad file.
		expect(errorCodeOf(error)).toBe("ENGINE_FAILURE");
	});

	it("keeps jSquash's lossless forcing", async () => {
		fakes.script.single.push(succeed);
		const encoder = await freshEncoder();

		await encoder.encode(image, { lossless: true, quality: 40, subsample: 1 });

		expect(encodedBy("single")[0]?.[3]).toMatchObject({
			quality: 100,
			qualityAlpha: -1,
			subsample: 3,
			bitDepth: 8,
		});
	});
});

describe("avifRetrySpeed", () => {
	it("goes two steps faster, never below 8 and never past 10", async () => {
		const { avifRetrySpeed } = await import("../encoders/avif");
		expect([0, 4, 6, 7, 8, 9, 10].map(avifRetrySpeed)).toEqual([
			8, 8, 8, 9, 10, 10, 10,
		]);
	});
});
