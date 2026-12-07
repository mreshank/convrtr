import { describe, expect, it } from "vitest";
import { modToWavEngine } from "../index";
import { channelsForModTag, convertModToWav, parseMod } from "../parser";

/**
 * Regression tests for a production report: coin.mod converted to a 2.5 s
 * WAV that was entirely silent, so normalise-wav then failed on it.
 *
 * The cause was the note decoder swapping the two halves of the sample
 * number (byte 0 holds the high nibble, byte 2 the low one). Sample 1 was
 * read as sample 16 and sample 2 as 32, so nearly every module played empty
 * sample slots. The old fixture was built with the same swap, so it passed.
 */

interface Cell {
	row: number;
	channel: number;
	sample?: number;
	period?: number;
	effect?: number;
	param?: number;
}

interface SampleSpec {
	slot: number; // 1-based
	data: Int8Array;
	volume?: number;
	loop?: boolean;
}

/** Encodes one note exactly as ProTracker stores it. */
function encodeCell(cell: Cell): number[] {
	const sample = cell.sample ?? 0;
	const period = cell.period ?? 0;
	return [
		(sample & 0xf0) | ((period >> 8) & 0x0f),
		period & 0xff,
		((sample & 0x0f) << 4) | ((cell.effect ?? 0) & 0x0f),
		cell.param ?? 0,
	];
}

function square(length: number, amplitude = 100): Int8Array {
	const out = new Int8Array(length);
	for (let i = 0; i < length; i++) {
		out[i] = i % 32 < 16 ? amplitude : -amplitude;
	}
	return out;
}

function buildMod(options: {
	tag?: string; // undefined builds a 15-sample SoundTracker module
	channels?: number;
	samples: SampleSpec[];
	cells: Cell[];
	order?: number[];
	songLength?: number;
	storedPatterns?: number;
}): Uint8Array {
	const fifteen = options.tag === undefined;
	const sampleSlots = fifteen ? 15 : 31;
	const channels = options.channels ?? 4;
	const order = options.order ?? [0];
	const storedPatterns = options.storedPatterns ?? 1;
	const headerSize = fifteen ? 600 : 1084;
	const patternBytes = 64 * channels * 4;

	const sampleData: Int8Array[] = [];
	for (let slot = 1; slot <= sampleSlots; slot++) {
		sampleData.push(
			options.samples.find((s) => s.slot === slot)?.data ?? new Int8Array(0),
		);
	}
	const sampleBytes = sampleData.reduce((n, d) => n + d.length, 0);

	const buf = new Uint8Array(
		headerSize + storedPatterns * patternBytes + sampleBytes,
	);
	buf.set(new TextEncoder().encode("coin"), 0);

	for (const spec of options.samples) {
		const at = 20 + (spec.slot - 1) * 30;
		const words = spec.data.length / 2;
		buf[at + 22] = words >> 8;
		buf[at + 23] = words & 0xff;
		buf[at + 25] = spec.volume ?? 64;
		buf[at + 29] = spec.loop ? 0 : 1; // repeat length in words
		if (spec.loop) {
			buf[at + 28] = words >> 8;
			buf[at + 29] = words & 0xff;
		}
	}

	const songAt = 20 + sampleSlots * 30;
	buf[songAt] = options.songLength ?? order.length;
	buf[songAt + 1] = fifteen ? 120 : 127;
	order.forEach((pattern, i) => {
		buf[songAt + 2 + i] = pattern;
	});
	if (!fifteen) {
		buf.set(new TextEncoder().encode(options.tag), 1080);
	}

	for (const cell of options.cells) {
		const at = headerSize + cell.row * channels * 4 + cell.channel * 4;
		buf.set(encodeCell(cell), at);
	}

	let at = headerSize + storedPatterns * patternBytes;
	for (const data of sampleData) {
		buf.set(new Uint8Array(data.buffer, data.byteOffset, data.length), at);
		at += data.length;
	}
	return buf;
}

function frames(wav: Uint8Array): Int16Array {
	return new Int16Array(
		wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.byteLength),
	);
}

function peak(samples: Int16Array, from = 0, to = samples.length): number {
	let max = 0;
	for (let i = from; i < to; i++)
		max = Math.max(max, Math.abs(samples[i] ?? 0));
	return max;
}

const C2 = 428;

describe("MOD rendering is not silent", () => {
	it("plays sample 1 from a ProTracker M.K. module", async () => {
		const mod = buildMod({
			tag: "M.K.",
			samples: [{ slot: 1, data: square(2000), loop: true }],
			cells: [{ row: 0, channel: 0, sample: 1, period: C2 }],
		});
		expect(parseMod(mod).patterns[0]?.rows[0]?.[0]?.sampleNumber).toBe(1);

		const out = new Uint8Array(
			await modToWavEngine.run(mod.slice().buffer, {}, () => {}),
		);
		expect(peak(frames(out))).toBeGreaterThan(5000);
	});

	it("plays samples 2 and 17, whose numbers span both nibbles", () => {
		const mod = buildMod({
			tag: "M.K.",
			samples: [
				{ slot: 2, data: square(2000), loop: true },
				{ slot: 17, data: square(2000), loop: true },
			],
			cells: [
				{ row: 0, channel: 1, sample: 2, period: C2 },
				{ row: 0, channel: 2, sample: 17, period: C2 },
			],
		});
		const notes = parseMod(mod).patterns[0]?.rows[0];
		expect(notes?.[1]?.sampleNumber).toBe(2);
		expect(notes?.[2]?.sampleNumber).toBe(17);
		expect(peak(frames(convertModToWav(mod).wavBuffer))).toBeGreaterThan(5000);
	});

	it("plays a 15-sample Ultimate SoundTracker module with no tag", () => {
		const mod = buildMod({
			samples: [{ slot: 1, data: square(2000), loop: true }],
			cells: [{ row: 0, channel: 0, sample: 1, period: C2 }],
		});
		const { header } = parseMod(mod);
		expect(header.samples[0]?.length).toBe(2000);
		expect(peak(frames(convertModToWav(mod).wavBuffer))).toBeGreaterThan(5000);
	});

	it.each([
		["6CHN", 6],
		["8CHN", 8],
		["12CH", 12],
		["FLT4", 4],
		["M!K!", 4],
	])("reads the channel count from the %s tag", (tag, channels) => {
		expect(channelsForModTag(tag)).toBe(channels);
		const mod = buildMod({
			tag,
			channels,
			samples: [{ slot: 1, data: square(2000), loop: true }],
			cells: [{ row: 0, channel: channels - 1, sample: 1, period: C2 }],
		});
		expect(parseMod(mod).header.channels).toBe(channels);
		expect(peak(frames(convertModToWav(mod).wavBuffer))).toBeGreaterThan(1000);
	});

	it("replays a one-shot sample on a later note that omits the sample number", () => {
		const mod = buildMod({
			tag: "M.K.",
			samples: [{ slot: 1, data: square(200) }], // ends after a few ms
			cells: [
				{ row: 0, channel: 0, sample: 1, period: C2 },
				{ row: 16, channel: 0, period: C2 }, // same sample, no number
			],
		});
		const pcm = frames(convertModToWav(mod).wavBuffer);
		const rowFrames = 6 * 882; // speed 6, 125 BPM, 44.1 kHz
		const row16 = 16 * rowFrames * 2; // interleaved stereo
		expect(peak(pcm, row16, row16 + rowFrames * 2)).toBeGreaterThan(5000);
	});

	it("fades in with a volume slide from volume 0", () => {
		const cells: Cell[] = [
			{ row: 0, channel: 0, sample: 1, period: C2, effect: 0x0c, param: 0 },
		];
		for (let row = 1; row < 16; row++) {
			cells.push({ row, channel: 0, effect: 0x0a, param: 0x40 });
		}
		const mod = buildMod({
			tag: "M.K.",
			samples: [{ slot: 1, data: square(2000), loop: true }],
			cells,
		});
		expect(peak(frames(convertModToWav(mod).wavBuffer))).toBeGreaterThan(5000);
	});

	it("finds the sample data when patterns past the song length are stored", () => {
		const mod = buildMod({
			tag: "M.K.",
			samples: [{ slot: 1, data: square(2000), loop: true }],
			cells: [{ row: 0, channel: 0, sample: 1, period: C2 }],
			order: [0, 1], // pattern 1 is stored but not played
			songLength: 1,
			storedPatterns: 2,
		});
		expect(parseMod(mod).header.numPatterns).toBe(2);
		expect(peak(frames(convertModToWav(mod).wavBuffer))).toBeGreaterThan(5000);
	});

	it("treats F20 and above as tempo, not speed", () => {
		const mod = buildMod({
			tag: "M.K.",
			samples: [{ slot: 1, data: square(2000), loop: true }],
			cells: [
				{
					row: 0,
					channel: 0,
					sample: 1,
					period: C2,
					effect: 0x0f,
					param: 0x20,
				},
			],
		});
		const seconds = convertModToWav(mod).durationSeconds;
		// 64 rows x 6 ticks at 32 BPM is 30 s; 64 rows x 32 ticks at 125 BPM is 41 s.
		expect(seconds).toBeGreaterThan(29);
		expect(seconds).toBeLessThan(31);
	});
});
