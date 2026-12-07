import { describe, expect, it, vi } from "vitest";
import {
	amrDecodeArgs,
	amrToWavEngine,
	decodeAmrWithFfmpeg,
	type FfmpegSession,
	prepareAmrStream,
} from "../index";

function createMockAmrNbFile(frameCount = 5, mode = 7): Uint8Array {
	// Mode 7: 12.2 kbps, 31 bytes payload + 1 byte TOC = 32 bytes per frame
	const payloadSize = 31;
	const buffer = new Uint8Array(6 + frameCount * (1 + payloadSize));
	buffer.set([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a], 0); // "#!AMR\n"
	let offset = 6;
	for (let f = 0; f < frameCount; f++) {
		buffer[offset++] = (mode << 3) | 0x04; // FT, Q=1
		for (let p = 0; p < payloadSize; p++) {
			buffer[offset++] = (f * 17 + p * 31) & 0xff;
		}
	}
	return buffer;
}

function createMockAmrWbFile(frameCount = 3, mode = 0): Uint8Array {
	// Mode 0: 6.60 kbps, 17 bytes payload + 1 byte TOC = 18 bytes per frame
	const payloadSize = 17;
	const buffer = new Uint8Array(9 + frameCount * (1 + payloadSize));
	buffer.set([0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a], 0);
	let offset = 9;
	for (let f = 0; f < frameCount; f++) {
		buffer[offset++] = (mode << 3) | 0x04;
		for (let p = 0; p < payloadSize; p++) {
			buffer[offset++] = (f * 13 + p * 29) & 0xff;
		}
	}
	return buffer;
}

/** A WAV ffmpeg might write: 44-byte header plus some samples. */
function fakeWav(samples = 160): Uint8Array {
	const out = new Uint8Array(44 + samples * 2);
	out.set([0x52, 0x49, 0x46, 0x46], 0);
	return out;
}

function mockSession(exitCode = 0, output: Uint8Array = fakeWav()) {
	const written: Array<{ name: string; data: Uint8Array }> = [];
	const exec = vi.fn(async (_args: string[]) => exitCode);
	const session: FfmpegSession = {
		on: () => undefined,
		load: async () => undefined,
		writeFile: async (name, data) => {
			written.push({ name, data });
		},
		exec,
		readFile: async () => output,
	};
	return { session, written, exec };
}

describe("AMR preparation", () => {
	it("validates AMR-NB and AMR-WB streams and counts their frames", () => {
		const nb = prepareAmrStream(createMockAmrNbFile(10, 7));
		expect(nb).toMatchObject({
			format: "AMR-NB",
			container: "amr",
			frameCount: 10,
			headerAdded: false,
		});
		const wb = prepareAmrStream(createMockAmrWbFile(5, 0));
		expect(wb).toMatchObject({ format: "AMR-WB", frameCount: 5 });
	});

	it("classifies invalid and truncated AMR input", () => {
		expect(() => prepareAmrStream(new Uint8Array([1, 2, 3]))).toThrow(
			expect.objectContaining({
				name: "InputError",
				code: "UNSUPPORTED_INPUT",
			}),
		);
		// Header present, no frames: the right format, but cut off
		expect(() =>
			prepareAmrStream(new Uint8Array([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a])),
		).toThrow(expect.objectContaining({ code: "CORRUPT_INPUT" }));
	});
});

describe("AMR decoding through ffmpeg", () => {
	it("asks ffmpeg for 16-bit PCM at the chosen rate and channels", () => {
		expect(amrDecodeArgs("input.amr", "output.wav", 44100, true)).toEqual([
			"-i",
			"input.amr",
			"-vn",
			"-ar",
			"44100",
			"-ac",
			"2",
			"-c:a",
			"pcm_s16le",
			"output.wav",
		]);
	});

	it("hands the real decoder the prepared stream and returns its WAV", async () => {
		const prepared = prepareAmrStream(createMockAmrNbFile(4, 7));
		const { session, written, exec } = mockSession();
		const wav = await decodeAmrWithFfmpeg(
			prepared,
			{ sampleRate: 8000, stereo: false },
			() => {},
			async () => session,
		);
		expect(written[0]?.name).toBe("input.amr");
		expect(written[0]?.data).toBe(prepared.bytes);
		expect(exec.mock.calls[0]?.[0]).toContain("pcm_s16le");
		expect(wav.byteLength).toBe(44 + 320);
	});

	it("reports a decoder failure instead of returning made-up audio", async () => {
		const prepared = prepareAmrStream(createMockAmrNbFile(4, 7));
		const { session } = mockSession(1);
		await expect(
			decodeAmrWithFfmpeg(
				prepared,
				{ sampleRate: 8000, stereo: false },
				() => {},
				async () => session,
			),
		).rejects.toThrow(/could not decode this AMR-NB audio/);
	});

	it("rejects an empty decode", async () => {
		const prepared = prepareAmrStream(createMockAmrNbFile(4, 7));
		const { session } = mockSession(0, fakeWav(0));
		await expect(
			decodeAmrWithFfmpeg(
				prepared,
				{ sampleRate: 8000, stereo: false },
				() => {},
				async () => session,
			),
		).rejects.toThrow(/holds no audio/);
	});

	it("rejects non-AMR input before fetching the decoder", async () => {
		await expect(
			amrToWavEngine.run(
				new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer,
				{ sampleRate: 8000 },
				() => {},
			),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
	});
});
