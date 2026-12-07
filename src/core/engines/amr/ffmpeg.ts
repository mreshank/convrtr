import { coreUrls } from "../audio/legacy";
import type { PreparedAmr } from "./parser";

/**
 * Real AMR decoding, through the ffmpeg.wasm build the legacy-format tools
 * already self-host. That build carries FFmpeg's own `amrnb` and `amrwb`
 * decoders (the 3GPP reference algorithms), which is the only AMR decoder
 * convrtr ships; there is no browser API for AMR.
 */

/** The slice of `@ffmpeg/ffmpeg`'s `FFmpeg` class this module uses. */
export interface FfmpegSession {
	on(event: "log", callback: (event: { message: string }) => void): unknown;
	on(
		event: "progress",
		callback: (event: { progress: number }) => void,
	): unknown;
	load(urls: ReturnType<typeof coreUrls>): Promise<unknown>;
	writeFile(name: string, data: Uint8Array): Promise<unknown>;
	exec(args: string[]): Promise<number>;
	readFile(name: string): Promise<Uint8Array | string>;
}

async function createDefaultSession(): Promise<FfmpegSession> {
	const { FFmpeg } = await import("@ffmpeg/ffmpeg");
	const ffmpeg = new FFmpeg();
	await ffmpeg.load(coreUrls());
	return ffmpeg as unknown as FfmpegSession;
}

/**
 * ffmpeg arguments for decoding to 16-bit PCM WAV at the chosen rate and
 * channel count. ffmpeg's own resampler does the rate change, rather than
 * the linear interpolation the old synthesiser used.
 */
export function amrDecodeArgs(
	inputName: string,
	outputName: string,
	sampleRate: number,
	stereo: boolean,
): string[] {
	return [
		"-i",
		inputName,
		"-vn",
		"-ar",
		String(sampleRate),
		"-ac",
		stereo ? "2" : "1",
		"-c:a",
		"pcm_s16le",
		outputName,
	];
}

export async function decodeAmrWithFfmpeg(
	prepared: PreparedAmr,
	options: { sampleRate: number; stereo: boolean },
	onProgress: (ratio: number, phase: string) => void,
	createSession: () => Promise<FfmpegSession> = createDefaultSession,
): Promise<ArrayBuffer> {
	onProgress(0.02, "DOWNLOAD");
	const ffmpeg = await createSession();

	const log: string[] = [];
	ffmpeg.on("log", ({ message }) => {
		log.push(message);
		if (log.length > 40) log.shift();
	});
	ffmpeg.on("progress", ({ progress }) => {
		if (Number.isFinite(progress) && progress > 0) {
			onProgress(0.2 + Math.min(1, progress) * 0.75, "DECODE");
		}
	});

	const inputName = `input.${prepared.container}`;
	const outputName = "output.wav";
	await ffmpeg.writeFile(inputName, prepared.bytes);

	onProgress(0.2, "DECODE");
	const code = await ffmpeg.exec(
		amrDecodeArgs(inputName, outputName, options.sampleRate, options.stereo),
	);
	if (code !== 0) {
		const detail = log.slice(-3).join(" ").trim();
		throw new Error(
			prepared.container === "3gp"
				? `ffmpeg could not find AMR audio it can decode in this 3GP/MP4 file (exit ${code}).${detail ? ` ${detail}` : ""}`
				: `ffmpeg could not decode this ${prepared.format} audio (exit ${code}).${detail ? ` ${detail}` : ""}`,
		);
	}

	const output = await ffmpeg.readFile(outputName);
	const bytes =
		typeof output === "string" ? new TextEncoder().encode(output) : output;
	// A WAV header alone is 44 bytes; anything that small holds no audio.
	if (bytes.byteLength <= 44) {
		throw new Error(
			"ffmpeg reported success but the decoded WAV holds no audio.",
		);
	}

	onProgress(1, "COMPLETE");
	return bytes.slice().buffer as ArrayBuffer;
}
