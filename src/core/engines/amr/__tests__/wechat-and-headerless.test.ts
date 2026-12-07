import { encode } from "silk-wasm";
import { describe, expect, it } from "vitest";
import { amrToWavEngine, detectAmrLayout, prepareAmrStream } from "../index";

/**
 * Regression tests for production "Missing '#!AMR\n' or '#!AMR-WB\n' header
 * signature" failures: a batch of WeChat voice messages (32 hex character
 * names, 3-32 KB) saved as .amr, which are really Silk v3.
 */

function toBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer;
}

/** A WeChat voice message: 0x02 "#!SILK_V3" then Silk packets, no terminator. */
async function weChatVoiceMessage(seconds: number): Promise<Uint8Array> {
	const rate = 24000;
	const samples = Math.round(rate * seconds);
	const pcm = new Int16Array(samples);
	for (let i = 0; i < samples; i++) {
		pcm[i] = Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 10000);
	}
	const silk = (await encode(new Uint8Array(pcm.buffer), rate)).data;
	expect(silk[0]).toBe(0x02);
	return silk;
}

/** Raw AMR frames with no "#!AMR" file header. */
function headerlessFrames(
	frameCount: number,
	frameType: number,
	payloadSize: number,
): Uint8Array {
	const out = new Uint8Array(frameCount * (1 + payloadSize));
	let at = 0;
	for (let f = 0; f < frameCount; f++) {
		out[at++] = (frameType << 3) | 0x04; // F=0, Q=1
		for (let p = 0; p < payloadSize; p++) out[at++] = (f * 31 + p * 7) & 0xff;
	}
	return out;
}

function pcmOf(wav: ArrayBuffer): Int16Array {
	return new Int16Array(wav, 44);
}

describe("amr-to-wav with WeChat Silk voice messages", () => {
	it("decodes a Silk voice message saved as .amr instead of rejecting it", async () => {
		const file = await weChatVoiceMessage(1.5);
		const notices: string[] = [];

		const wav = await amrToWavEngine.run(
			toBuffer(file),
			{ sampleRate: 8000, stereo: false },
			() => {},
			(m) => notices.push(m),
		);

		const view = new DataView(wav);
		expect(view.getUint32(24, true)).toBe(8000); // the preset's rate
		expect(view.getUint16(22, true)).toBe(1);
		const pcm = pcmOf(wav);
		expect(pcm.length).toBeGreaterThan(8000); // over a second
		expect(pcm.some((s) => Math.abs(s) > 2000)).toBe(true);
		expect(notices[0]).toMatch(/Silk format, not AMR/);
	});

	it("honours the stereo 44.1 kHz preset for Silk content", async () => {
		const file = await weChatVoiceMessage(0.5);
		const wav = await amrToWavEngine.run(
			toBuffer(file),
			{ sampleRate: 44100, stereo: true },
			() => {},
		);
		const view = new DataView(wav);
		expect(view.getUint32(24, true)).toBe(44100);
		expect(view.getUint16(22, true)).toBe(2);
	});

	it("names Silk content when the AMR stream preparer is called directly", async () => {
		const file = await weChatVoiceMessage(0.3);
		expect(() => prepareAmrStream(file)).toThrow(
			expect.objectContaining({
				code: "UNSUPPORTED_INPUT",
				message: expect.stringMatching(/Silk voice message/),
			}),
		);
	});
});

describe("amr-to-wav with headerless AMR", () => {
	it("accepts raw AMR-NB frames without the #!AMR magic", () => {
		const raw = headerlessFrames(50, 7, 31); // 12.2 kbps
		expect(detectAmrLayout(raw)).toEqual({
			isWideBand: false,
			offset: 0,
			headerless: true,
		});
		const prepared = prepareAmrStream(raw);
		expect(prepared.format).toBe("AMR-NB");
		expect(prepared.frameCount).toBe(50);
		// The decoder needs the header, so it is added in front of the frames.
		expect(prepared.headerAdded).toBe(true);
		expect(new TextDecoder().decode(prepared.bytes.subarray(0, 6))).toBe(
			"#!AMR\n",
		);
		expect(prepared.bytes.subarray(6)).toEqual(raw);
	});

	it("accepts raw AMR-WB frames without the #!AMR-WB magic", () => {
		const raw = headerlessFrames(40, 8, 60); // 23.85 kbps
		const prepared = prepareAmrStream(raw);
		expect(prepared.format).toBe("AMR-WB");
		expect(prepared.frameCount).toBe(40);
		expect(new TextDecoder().decode(prepared.bytes.subarray(0, 9))).toBe(
			"#!AMR-WB\n",
		);
	});

	it("still rejects bytes whose frame headers do not validate", () => {
		const raw = headerlessFrames(50, 7, 31);
		raw[32 * 20] = 0xff; // a table-of-contents byte with the F bit set
		expect(() => prepareAmrStream(raw)).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED_INPUT" }),
		);
	});

	it("hands a 3GP/MP4 recording to the decoder as a container", () => {
		const mp4 = new Uint8Array(64);
		mp4.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x33, 0x67, 0x70, 0x34]);
		const prepared = prepareAmrStream(mp4);
		expect(prepared.container).toBe("3gp");
		expect(prepared.bytes).toBe(mp4);
	});
});
