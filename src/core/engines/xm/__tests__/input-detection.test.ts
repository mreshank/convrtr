import { describe, expect, it } from "vitest";
import { convertXmToWav, startsWithId3v2, xmToWavEngine } from "../index";

/**
 * Regression tests for production "Missing 'Extended Module: ' signature"
 * failures: dozens of 9-22 MB .xm files with Chinese names, which are
 * Ximalaya audiobook downloads (ID3-tagged, encrypted), not FastTracker
 * modules. They must be reported as unsupported input, not engine failures,
 * and genuine modules with less common headers must keep converting.
 */

function ascii(text: string, length: number): number[] {
	const out: number[] = [];
	for (let i = 0; i < length; i++) out.push(text.charCodeAt(i) || 0);
	return out;
}

function u16(v: number): number[] {
	return [v & 0xff, (v >> 8) & 0xff];
}

function u32(v: number): number[] {
	return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
}

interface XmOptions {
	signature?: string;
	version?: number;
}

/**
 * A one-pattern, one-instrument module that plays a square wave on channel 0
 * for 32 rows. Version 0x0104 stores patterns before instruments; 0x0102 and
 * 0x0103 store instrument headers, then patterns, then the sample data.
 */
function buildXm({
	signature = "Extended Module: ",
	version = 0x0104,
}: XmOptions = {}): Uint8Array {
	const channels = 2;
	const rows = 32;

	const header = [
		...ascii(signature, 17),
		...ascii("Square Test", 20),
		0x1a,
		...ascii("FastTracker v2.00", 20),
		...u16(version),
		...u32(276),
		...u16(1), // song length
		...u16(0), // restart
		...u16(channels),
		...u16(1), // patterns
		...u16(1), // instruments
		...u16(1), // linear frequencies
		...u16(6),
		...u16(125),
		...new Array(256).fill(0), // order table: pattern 0
	];

	// Row 0 channel 0 plays C-4 with instrument 1; everything else is empty.
	const packed: number[] = [0x83, 49, 1];
	for (let cell = 1; cell < rows * channels; cell++) packed.push(0x80);
	const pattern =
		version === 0x0102
			? [...u32(8), 0, rows - 1, ...u16(packed.length), ...packed]
			: [...u32(9), 0, ...u16(rows), ...u16(packed.length), ...packed];

	const sampleLength = 64;
	const instrumentHeader = [
		...u32(263),
		...ascii("Square", 22),
		0,
		...u16(1), // one sample
		...u32(40),
		...new Array(96).fill(0), // every note maps to sample 0
		...new Array(263 - 33 - 96).fill(0),
	];
	const sampleHeader = [
		...u32(sampleLength),
		...u32(0), // loop start
		...u32(sampleLength), // loop length
		64, // volume
		0, // finetune
		0x01, // forward loop, 8-bit
		128,
		0,
		0,
		...ascii("square", 22),
	];
	const sampleData: number[] = [];
	let last = 0;
	for (let i = 0; i < sampleLength; i++) {
		const value = i < sampleLength / 2 ? 100 : -100;
		sampleData.push((value - last) & 0xff);
		last = value;
	}

	const body =
		version === 0x0102 || version === 0x0103
			? [...instrumentHeader, ...sampleHeader, ...pattern, ...sampleData]
			: [...pattern, ...instrumentHeader, ...sampleHeader, ...sampleData];

	return new Uint8Array([...header, ...body]);
}

function peak(wav: Uint8Array): number {
	const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
	let max = 0;
	for (let at = 44; at + 2 <= wav.length; at += 2) {
		max = Math.max(max, Math.abs(view.getInt16(at, true)));
	}
	return max;
}

/** An ID3v2.3 tag followed by opaque bytes, the shape of a Ximalaya .xm. */
function ximalayaLike(size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	bytes.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x08, 0x00]);
	bytes.set(ascii("TSIZ", 4), 10);
	for (let i = 1034; i < size; i++) bytes[i] = (i * 197 + 13) & 0xff;
	return bytes;
}

describe("xm-to-wav input detection", () => {
	it("identifies a Ximalaya download and refuses it as UNSUPPORTED_INPUT", async () => {
		const file = ximalayaLike(256 * 1024);
		expect(startsWithId3v2(file)).toBe(true);

		await expect(
			xmToWavEngine.run(file.buffer as ArrayBuffer, {}, () => {}),
		).rejects.toMatchObject({
			name: "InputError",
			code: "UNSUPPORTED_INPUT",
			message:
				"This looks like an encrypted Ximalaya audiobook download, not a FastTracker II module. Ximalaya .xm files are protected audio, and convrtr cannot convert them.",
		});
	});

	it("refuses any other non-module file as UNSUPPORTED_INPUT", () => {
		const zip = new Uint8Array(1000);
		zip.set([0x50, 0x4b, 0x03, 0x04]);
		expect(() => convertXmToWav(zip)).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED_INPUT" }),
		);
	});

	it("does not mistake a tiny non-module for a truncated one", () => {
		expect(() => convertXmToWav(new Uint8Array([1, 2, 3]))).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED_INPUT" }),
		);
	});
});

describe("xm-to-wav with genuine modules", () => {
	it("renders a standard 1.04 module", () => {
		const result = convertXmToWav(buildXm(), { maxDurationSeconds: 5 });
		expect(peak(result.wavBuffer)).toBeGreaterThan(1000);
	});

	it('accepts the lower-case "Extended module: " signature some trackers wrote', () => {
		const result = convertXmToWav(buildXm({ signature: "Extended module: " }), {
			maxDurationSeconds: 5,
		});
		expect(result.metadata.title).toBe("Square Test");
		expect(peak(result.wavBuffer)).toBeGreaterThan(1000);
	});

	it("renders a version 1.03 module, whose patterns follow the instruments", () => {
		const result = convertXmToWav(buildXm({ version: 0x0103 }), {
			maxDurationSeconds: 5,
		});
		expect(peak(result.wavBuffer)).toBeGreaterThan(1000);
	});

	it("renders a version 1.02 module, whose row count is a single byte", () => {
		const result = convertXmToWav(buildXm({ version: 0x0102 }), {
			maxDurationSeconds: 5,
		});
		expect(peak(result.wavBuffer)).toBeGreaterThan(1000);
		expect(result.metadata.durationSeconds).toBeGreaterThan(1);
	});
});
