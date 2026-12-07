import { encode } from "silk-wasm";
import { describe, expect, it } from "vitest";
import { silkToWavEngine } from "../index";
import {
	MAX_SILK_PACKET_BYTES,
	prepareSilkStream,
	scanSilkPackets,
} from "../parser";

/**
 * Regression tests for production "memory access out of bounds" and
 * "Cannot read properties of undefined (reading 'call')" failures.
 *
 * silk-wasm trusts every length field in the file. These fixtures each hand
 * it a stream that makes it copy past its fixed stack buffer (or copy a
 * negative length), which is what the unpatched engine did with them.
 */

const SAMPLE_RATE = 24000;
const MAGIC = new TextEncoder().encode("#!SILK_V3");

async function encodeTone(seconds: number): Promise<Uint8Array> {
	const samples = Math.round(SAMPLE_RATE * seconds);
	const pcm = new Int16Array(samples);
	for (let i = 0; i < samples; i++) {
		pcm[i] = Math.round(Math.sin((i / SAMPLE_RATE) * 2 * Math.PI * 330) * 9000);
	}
	// silk-wasm emits the WeChat layout: 0x02 "#!SILK_V3" then packets.
	return (await encode(new Uint8Array(pcm.buffer), SAMPLE_RATE)).data;
}

function concat(...parts: ArrayLike<number>[]): Uint8Array {
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

/** The packets of an encoded stream, each with its 2-byte length prefix. */
function packetsOf(encoded: Uint8Array): Uint8Array[] {
	const packets: Uint8Array[] = [];
	let at = 10;
	while (at + 2 <= encoded.length) {
		const length = (encoded[at] ?? 0) | ((encoded[at + 1] ?? 0) << 8);
		packets.push(encoded.slice(at, at + 2 + length));
		at += 2 + length;
	}
	return packets;
}

function toBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer;
}

function rms(wav: ArrayBuffer): number {
	const pcm = new Int16Array(wav, 44);
	let sum = 0;
	for (const s of pcm) sum += s * s;
	return Math.sqrt(sum / Math.max(1, pcm.length));
}

describe("Silk packet framing", () => {
	it("walks length-prefixed packets and stops at an impossible length", () => {
		const bytes = concat(
			[3, 0, 1, 2, 3],
			[0, 0],
			[2, 0, 9, 9],
			[0x00, 0x7f], // 32512: far past any real packet
			[1, 2, 3],
		);
		const scan = scanSilkPackets(bytes, 0);
		expect(scan).toEqual({ packets: 3, audible: 2, end: 11, stop: "invalid" });
		expect(MAX_SILK_PACKET_BYTES).toBeLessThan(0x7f00);
	});

	it("recognises the 0xFFFF terminator and a cut-off final packet", () => {
		expect(scanSilkPackets(concat([1, 0, 7], [0xff, 0xff], [5]), 0).stop).toBe(
			"terminator",
		);
		expect(scanSilkPackets(concat([1, 0, 7], [9, 0, 1, 2]), 0)).toMatchObject({
			packets: 1,
			stop: "truncated",
		});
	});
});

describe("Silk decoding of streams that used to crash silk-wasm", () => {
	it("decodes a voice note followed by trailing junk instead of trapping", async () => {
		const voice = await encodeTone(1);
		// A large length field right after the real packets: the decoder used to
		// copy 32 KB into its 3.75 KB stack buffer.
		const junk = new Uint8Array(4000);
		junk[0] = 0x00;
		junk[1] = 0x7f;
		const file = concat(voice, junk);

		const notices: string[] = [];
		const wav = await silkToWavEngine.run(
			toBuffer(file),
			{},
			() => {},
			(m) => notices.push(m),
		);

		expect(wav.byteLength).toBeGreaterThan(44 + SAMPLE_RATE); // > 0.5 s
		expect(rms(wav)).toBeGreaterThan(500);
		expect(notices).toEqual([
			"The last 4000 bytes of this file are not valid Silk audio and were left out.",
		]);
	});

	it("decodes a Skype-style file that ends with the 0xFFFF terminator", async () => {
		const voice = await encodeTone(1);
		const skype = concat(voice.subarray(1), [0xff, 0xff]); // no 0x02 prefix
		const wav = await silkToWavEngine.run(toBuffer(skype), {}, () => {});
		expect(rms(wav)).toBeGreaterThan(500);
	});

	it("decodes a one-packet message, which made the decoder read the terminator as a length", async () => {
		const voice = await encodeTone(0.5);
		const [first] = packetsOf(voice);
		if (!first) throw new Error("encoder produced no packets");
		const tiny = concat([0x02], MAGIC, first, [0xff, 0xff]);

		const wav = await silkToWavEngine.run(toBuffer(tiny), {}, () => {});
		expect(wav.byteLength).toBeGreaterThan(44);
	});

	it("finds the Silk header behind a wrapper header", async () => {
		const voice = await encodeTone(1);
		const wrapped = concat(new TextEncoder().encode("#!AMR\n"), voice);

		const wav = await silkToWavEngine.run(toBuffer(wrapped), {}, () => {});
		expect(rms(wav)).toBeGreaterThan(500);
	});

	it("accepts a headerless packet stream only when it parses to the end", async () => {
		const voice = await encodeTone(1);
		const headerless = voice.subarray(10);
		const wav = await silkToWavEngine.run(toBuffer(headerless), {}, () => {});
		expect(rms(wav)).toBeGreaterThan(500);
	});

	it("rejects a file that is not Silk as UNSUPPORTED_INPUT instead of crashing", async () => {
		// An MP3 renamed to .silk: "ID3" reads as a 17,481-byte packet length.
		const mp3 = new Uint8Array(20000);
		mp3.set([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00]);
		for (let i = 10; i < mp3.length; i++) mp3[i] = (i * 151) & 0xff;

		await expect(
			silkToWavEngine.run(toBuffer(mp3), {}, () => {}),
		).rejects.toMatchObject({
			name: "InputError",
			code: "UNSUPPORTED_INPUT",
		});
	});

	it("reports a header with no readable audio as CORRUPT_INPUT", () => {
		const broken = concat([0x02], MAGIC, [0x00, 0x7f], new Uint8Array(64));
		expect(() => prepareSilkStream(broken)).toThrow(
			expect.objectContaining({ code: "CORRUPT_INPUT" }),
		);
	});

	it("decodes several files concurrently in one worker", async () => {
		const voice = await encodeTone(1);
		const junk = concat(voice, [0x00, 0x7f], new Uint8Array(500));
		const results = await Promise.all(
			[voice, junk, voice, junk].map((f) =>
				silkToWavEngine.run(toBuffer(f), {}, () => {}),
			),
		);
		for (const wav of results) expect(rms(wav)).toBeGreaterThan(500);
	});
});
