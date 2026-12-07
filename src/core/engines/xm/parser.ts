import { InputError } from "@/core/pipeline/input-error";
import type {
	XmConversionOptions,
	XmConversionResult,
	XmHeader,
	XmInstrument,
	XmMetadata,
	XmNote,
	XmPattern,
	XmSample,
} from "./types";

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
	const slice = bytes.subarray(offset, offset + length);
	let s = "";
	for (let i = 0; i < slice.length; i++) {
		const b = slice[i] ?? 0;
		if (b === 0) break;
		if (b >= 32 && b <= 126) s += String.fromCharCode(b);
	}
	return s.trim();
}

/**
 * "Extended Module:" without its trailing space, compared case-insensitively:
 * a few early trackers wrote "Extended module: ".
 */
const XM_SIGNATURE = "extended module:";

/** Fixed fields up to and including the default BPM. */
const XM_FIXED_HEADER_BYTES = 80;

/**
 * True when the file opens with an ID3v2 tag ("ID3", major version 2-4,
 * syncsafe size bytes). A FastTracker module never does; a Ximalaya .xm
 * download always does, because it is an encrypted audiobook track whose
 * ID3 tag carries the encryption parameters.
 */
export function startsWithId3v2(bytes: Uint8Array): boolean {
	if (bytes.length < 10) return false;
	if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return false;
	const major = bytes[3] ?? 0;
	if (major < 2 || major > 4) return false;
	for (let i = 6; i < 10; i++) {
		if (((bytes[i] ?? 0) & 0x80) !== 0) return false;
	}
	return true;
}

/**
 * Throws an `InputError` unless `bytes` starts like a FastTracker II module.
 */
export function assertXmSignature(bytes: Uint8Array): void {
	let sig = "";
	for (let i = 0; i < XM_SIGNATURE.length && i < bytes.length; i++) {
		sig += String.fromCharCode(bytes[i] ?? 0).toLowerCase();
	}
	if (sig === XM_SIGNATURE) return;

	if (startsWithId3v2(bytes)) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This looks like an encrypted Ximalaya audiobook download, not a FastTracker II module. Ximalaya .xm files are protected audio, and convrtr cannot convert them.",
		);
	}
	throw new InputError(
		"UNSUPPORTED_INPUT",
		'This file is not a FastTracker II module. XM modules start with the text "Extended Module:", and this file does not.',
	);
}

function emptyNote(): XmNote {
	return { note: 0, instrument: 0, volume: 0, effectType: 0, effectParam: 0 };
}

/**
 * Reads `count` patterns starting at `pos`. Version 1.02 files store the row
 * count in one byte (rows - 1); every later version uses two.
 */
function readPatterns(
	bytes: Uint8Array,
	view: DataView,
	pos: number,
	count: number,
	channels: number,
	version: number,
): { patterns: XmPattern[]; pos: number } {
	const patterns: XmPattern[] = [];

	for (let p = 0; p < count; p++) {
		if (pos + 9 > bytes.length) break;

		const patHeaderLen = view.getUint32(pos, true);
		let numRows: number;
		let packedDataSize: number;
		if (version === 0x0102) {
			numRows = (bytes[pos + 5] ?? 0) + 1;
			packedDataSize = view.getUint16(pos + 6, true);
		} else {
			numRows = view.getUint16(pos + 5, true);
			packedDataSize = view.getUint16(pos + 7, true);
		}
		if (numRows === 0 || numRows > 256) numRows = 64;
		pos += patHeaderLen;

		const rows: XmNote[][] = [];

		if (packedDataSize === 0) {
			// Empty pattern
			for (let r = 0; r < numRows; r++) {
				const rowNotes: XmNote[] = [];
				for (let c = 0; c < channels; c++) rowNotes.push(emptyNote());
				rows.push(rowNotes);
			}
		} else {
			const endPacked = Math.min(pos + packedDataSize, bytes.length);

			for (let r = 0; r < numRows; r++) {
				const rowNotes: XmNote[] = [];

				for (let c = 0; c < channels; c++) {
					if (pos >= endPacked) {
						rowNotes.push(emptyNote());
						continue;
					}

					let note = 0;
					let instrument = 0;
					let volume = 0;
					let effectType = 0;
					let effectParam = 0;

					const b = bytes[pos++] ?? 0;

					if (b & 0x80) {
						if (b & 0x01) note = bytes[pos++] ?? 0;
						if (b & 0x02) instrument = bytes[pos++] ?? 0;
						if (b & 0x04) volume = bytes[pos++] ?? 0;
						if (b & 0x08) effectType = bytes[pos++] ?? 0;
						if (b & 0x10) effectParam = bytes[pos++] ?? 0;
					} else {
						note = b;
						instrument = bytes[pos++] ?? 0;
						volume = bytes[pos++] ?? 0;
						effectType = bytes[pos++] ?? 0;
						effectParam = bytes[pos++] ?? 0;
					}

					rowNotes.push({ note, instrument, volume, effectType, effectParam });
				}

				rows.push(rowNotes);
			}

			pos = endPacked;
		}

		patterns.push({ rows });
	}

	return { patterns, pos };
}

interface SampleHeader {
	name: string;
	length: number;
	loopStart: number;
	loopLength: number;
	volume: number;
	finetune: number;
	type: number;
	panning: number;
	relativeNote: number;
}

interface InstrumentHeader {
	name: string;
	sampleMapping: number[];
	sampleHeaders: SampleHeader[];
}

/** Reads one instrument header and its sample headers. */
function readInstrumentHeader(
	bytes: Uint8Array,
	view: DataView,
	pos: number,
): { header: InstrumentHeader; pos: number } | null {
	if (pos + 29 > bytes.length) return null;

	const instHeaderSize = view.getUint32(pos, true);
	const name = readAscii(bytes, pos + 4, 22);
	const numSamples = view.getUint16(pos + 27, true);

	if (numSamples === 0) {
		return {
			header: { name, sampleMapping: new Array(96).fill(0), sampleHeaders: [] },
			pos: pos + instHeaderSize,
		};
	}

	const sampleMapping: number[] = [];
	for (let k = 0; k < 96; k++) {
		sampleMapping.push(bytes[pos + 33 + k] ?? 0);
	}

	pos += instHeaderSize;

	const sampleHeaders: SampleHeader[] = [];
	for (let s = 0; s < numSamples; s++) {
		if (pos + 40 > bytes.length) break;

		sampleHeaders.push({
			length: view.getUint32(pos, true),
			loopStart: view.getUint32(pos + 4, true),
			loopLength: view.getUint32(pos + 8, true),
			volume: bytes[pos + 12] ?? 64,
			finetune: view.getInt8(pos + 13),
			type: bytes[pos + 14] ?? 0,
			panning: bytes[pos + 15] ?? 128,
			relativeNote: view.getInt8(pos + 16),
			name: readAscii(bytes, pos + 18, 22),
		});

		pos += 40;
	}

	return { header: { name, sampleMapping, sampleHeaders }, pos };
}

/** Reads the delta-encoded PCM for one instrument's samples. */
function readSampleData(
	bytes: Uint8Array,
	view: DataView,
	pos: number,
	sampleHeaders: SampleHeader[],
): { samples: XmSample[]; pos: number } {
	const samples: XmSample[] = [];

	for (const sh of sampleHeaders) {
		const is16Bit = (sh.type & 0x10) !== 0;
		const sampleCount = is16Bit ? Math.floor(sh.length / 2) : sh.length;
		const pcm = new Int16Array(
			Math.min(sampleCount, Math.max(0, bytes.length - pos)),
		);

		if (is16Bit) {
			let accum = 0;
			for (let i = 0; i < pcm.length; i++) {
				if (pos + 2 > bytes.length) break;
				const delta = view.getInt16(pos, true);
				pos += 2;
				accum = (accum + delta) | 0;
				accum = Math.max(-32768, Math.min(32767, accum));
				pcm[i] = accum;
			}
		} else {
			let accum = 0;
			for (let i = 0; i < pcm.length; i++) {
				if (pos >= bytes.length) break;
				const delta = view.getInt8(pos++);
				accum = (accum + delta) | 0;
				accum = Math.max(-128, Math.min(127, accum));
				pcm[i] = accum * 256;
			}
		}

		samples.push({
			name: sh.name,
			length: pcm.length,
			loopStart: is16Bit ? Math.floor(sh.loopStart / 2) : sh.loopStart,
			loopLength: is16Bit ? Math.floor(sh.loopLength / 2) : sh.loopLength,
			volume: sh.volume,
			finetune: sh.finetune,
			type: sh.type,
			panning: sh.panning,
			relativeNote: sh.relativeNote,
			data: pcm,
		});
	}

	return { samples, pos };
}

/**
 * Parses and synthesizes a Triton FastTracker II Extended Module (.xm) file
 * into a universal 16-bit stereo linear PCM RIFF WAV audio file.
 */
export function convertXmToWav(
	input: Uint8Array | ArrayBuffer,
	options: XmConversionOptions = {},
	onProgress?: (ratio: number, phase: string) => void,
): XmConversionResult {
	onProgress?.(0.05, "READ_HEADER");
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);

	assertXmSignature(bytes);

	if (bytes.length < XM_FIXED_HEADER_BYTES) {
		throw new InputError(
			"CORRUPT_INPUT",
			`This XM module is truncated. It is only ${bytes.length} bytes long, which is not enough for its header.`,
		);
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

	const title = readAscii(bytes, 17, 20) || "Untitled XM Module";
	const trackerName = readAscii(bytes, 38, 20) || "FastTracker II";
	const version = view.getUint16(58, true);
	const headerSize = view.getUint32(60, true);
	const songLength = Math.min(256, view.getUint16(64, true));
	const restartPos = view.getUint16(66, true);
	const channels = Math.max(1, Math.min(32, view.getUint16(68, true)));
	const patternsCount = view.getUint16(70, true);
	const instrumentsCount = view.getUint16(72, true);
	const flags = view.getUint16(74, true);
	const defaultTempo = Math.max(1, view.getUint16(76, true) || 6);
	const defaultBpm = Math.max(32, view.getUint16(78, true) || 125);

	const patternOrder: number[] = [];
	for (let i = 0; i < songLength; i++) {
		patternOrder.push(bytes[80 + i] ?? 0);
	}

	const _header: XmHeader = {
		title,
		trackerName,
		version,
		songLength,
		restartPos,
		channels,
		patternsCount,
		instrumentsCount,
		flags,
		defaultTempo,
		defaultBpm,
		patternOrder,
	};

	// Versions 1.02 and 1.03 (FT2 betas) store every instrument and sample
	// header first, then the patterns, then all sample data. 1.04 stores the
	// patterns first and each instrument's sample data after its headers.
	const legacyLayout = version === 0x0102 || version === 0x0103;

	let pos = 60 + headerSize;
	let patterns: XmPattern[] = [];
	const instruments: XmInstrument[] = [];

	if (!legacyLayout) {
		onProgress?.(0.15, "PARSE_PATTERNS");
		({ patterns, pos } = readPatterns(
			bytes,
			view,
			pos,
			patternsCount,
			channels,
			version,
		));

		onProgress?.(0.35, "PARSE_INSTRUMENTS");
		for (let instIdx = 0; instIdx < instrumentsCount; instIdx++) {
			const read = readInstrumentHeader(bytes, view, pos);
			if (!read) break;
			const data = readSampleData(
				bytes,
				view,
				read.pos,
				read.header.sampleHeaders,
			);
			pos = data.pos;
			instruments.push({
				name: read.header.name,
				samples: data.samples,
				sampleMapping: read.header.sampleMapping,
			});
		}
	} else {
		onProgress?.(0.15, "PARSE_INSTRUMENTS");
		const headers: InstrumentHeader[] = [];
		for (let instIdx = 0; instIdx < instrumentsCount; instIdx++) {
			const read = readInstrumentHeader(bytes, view, pos);
			if (!read) break;
			headers.push(read.header);
			pos = read.pos;
		}

		onProgress?.(0.35, "PARSE_PATTERNS");
		({ patterns, pos } = readPatterns(
			bytes,
			view,
			pos,
			patternsCount,
			channels,
			version,
		));

		for (const header of headers) {
			const data = readSampleData(bytes, view, pos, header.sampleHeaders);
			pos = data.pos;
			instruments.push({
				name: header.name,
				samples: data.samples,
				sampleMapping: header.sampleMapping,
			});
		}
	}

	onProgress?.(0.55, "SYNTHESIZING_AUDIO");

	const sampleRate = Number(options.sampleRate) || 44100;
	const maxDurationSeconds = Math.max(
		5,
		Math.min(600, Number(options.maxDurationSeconds) || 180),
	);
	const maxSamples = sampleRate * maxDurationSeconds;
	const stereoSep =
		typeof options.stereoSeparation === "number"
			? options.stereoSeparation
			: 0.7;

	// Mixer state per channel
	interface ChannelState {
		currentSample?: XmSample;
		samplePos: number;
		step: number;
		volume: number; // 0..64
		panning: number; // 0..255
		note: number;
	}

	const channelStates: ChannelState[] = [];
	for (let c = 0; c < channels; c++) {
		// Alternate stereo panning based on channel index
		const panVal =
			c % 2 === 0
				? Math.round(128 - 120 * stereoSep)
				: Math.round(128 + 120 * stereoSep);
		channelStates.push({
			samplePos: 0,
			step: 0,
			volume: 0,
			panning: Math.max(0, Math.min(255, panVal)),
			note: 0,
		});
	}

	const leftOut: number[] = [];
	const rightOut: number[] = [];

	let currentTempo = defaultTempo;
	let currentBpm = defaultBpm;

	function calculateStep(note: number, sample: XmSample): number {
		const realNote = note + sample.relativeNote;
		// FastTracker II linear frequency formula
		const period =
			10 * 12 * 16 * 4 - realNote * 16 * 4 - Math.round(sample.finetune / 2);
		const freq = 8363 * 2 ** ((6 * 12 * 16 * 4 - period) / (12 * 16 * 4));
		return freq / sampleRate;
	}

	// Play order table patterns
	orderLoop: for (let orderIdx = 0; orderIdx < songLength; orderIdx++) {
		const patIdx = patternOrder[orderIdx] ?? 0;
		const pattern = patterns[patIdx];
		if (!pattern) continue;

		for (let rowIdx = 0; rowIdx < pattern.rows.length; rowIdx++) {
			if (leftOut.length >= maxSamples) break orderLoop;

			const row = pattern.rows[rowIdx];

			// Process notes for this row
			for (let c = 0; c < channels; c++) {
				const cell = row?.[c];
				const ch = channelStates[c];
				if (!cell || !ch) continue;

				if (cell.instrument > 0) {
					const inst = instruments[cell.instrument - 1];
					if (inst && inst.samples.length > 0) {
						const sampleIdx =
							inst.sampleMapping[cell.note > 0 ? cell.note - 1 : 0] ?? 0;
						ch.currentSample = inst.samples[sampleIdx] ?? inst.samples[0];
						if (ch.currentSample) {
							ch.volume = ch.currentSample.volume;
						}
					}
				}

				if (cell.volume >= 0x10 && cell.volume <= 0x50) {
					ch.volume = cell.volume - 0x10;
				}

				if (cell.note > 0 && cell.note <= 96) {
					ch.note = cell.note;
					if (ch.currentSample) {
						ch.samplePos = 0;
						ch.step = calculateStep(cell.note, ch.currentSample);
					}
				} else if (cell.note === 97) {
					// Key off
					ch.volume = 0;
				}

				// Global tempo and speed effects
				if (cell.effectType === 0x0f) {
					if (cell.effectParam <= 0x1f && cell.effectParam > 0) {
						currentTempo = cell.effectParam;
					} else if (cell.effectParam >= 0x20) {
						currentBpm = cell.effectParam;
					}
				}
			}

			// Render audio frames for this row: ticks * framesPerTick
			const framesPerTick = Math.round((sampleRate * 2.5) / currentBpm);
			const totalFramesThisRow = currentTempo * framesPerTick;

			for (let f = 0; f < totalFramesThisRow; f++) {
				if (leftOut.length >= maxSamples) break orderLoop;

				let mixL = 0;
				let mixR = 0;

				for (let c = 0; c < channels; c++) {
					const ch = channelStates[c];
					const smp = ch?.currentSample;
					if (!ch || !smp || ch.volume <= 0 || ch.step <= 0) continue;

					const idx = Math.floor(ch.samplePos);
					if (idx >= smp.length) {
						// Loop handling
						if ((smp.type & 0x03) !== 0 && smp.loopLength > 2) {
							ch.samplePos =
								smp.loopStart +
								((ch.samplePos - smp.loopStart) % smp.loopLength);
						} else {
							continue;
						}
					}

					const curSample = smp.data[Math.floor(ch.samplePos)] ?? 0;
					const sampleScaled = (curSample * (ch.volume / 64)) / channels;

					const pan = ch.panning / 255;
					mixL += sampleScaled * (1 - pan);
					mixR += sampleScaled * pan;

					ch.samplePos += ch.step;
				}

				leftOut.push(Math.max(-32768, Math.min(32767, Math.round(mixL))));
				rightOut.push(Math.max(-32768, Math.min(32767, Math.round(mixR))));
			}
		}
	}

	onProgress?.(0.85, "BUILD_WAV");

	const sampleCount = leftOut.length;
	const numChannels = 2;
	const bitsPerSample = 16;
	const blockAlign = numChannels * (bitsPerSample / 8);
	const byteRate = sampleRate * blockAlign;
	const dataBytesLen = sampleCount * blockAlign;
	const wavTotalLen = 44 + dataBytesLen;

	const wavBuffer = new Uint8Array(wavTotalLen);
	const wavView = new DataView(wavBuffer.buffer);

	// "RIFF"
	wavBuffer[0] = 0x52;
	wavBuffer[1] = 0x49;
	wavBuffer[2] = 0x46;
	wavBuffer[3] = 0x46;
	wavView.setUint32(4, wavTotalLen - 8, true);

	// "WAVE"
	wavBuffer[8] = 0x57;
	wavBuffer[9] = 0x41;
	wavBuffer[10] = 0x56;
	wavBuffer[11] = 0x45;

	// "fmt "
	wavBuffer[12] = 0x66;
	wavBuffer[13] = 0x6d;
	wavBuffer[14] = 0x74;
	wavBuffer[15] = 0x20;
	wavView.setUint32(16, 16, true);
	wavView.setUint16(20, 1, true); // Linear PCM
	wavView.setUint16(22, numChannels, true);
	wavView.setUint32(24, sampleRate, true);
	wavView.setUint32(28, byteRate, true);
	wavView.setUint16(32, blockAlign, true);
	wavView.setUint16(34, bitsPerSample, true);

	// "data"
	wavBuffer[36] = 0x64;
	wavBuffer[37] = 0x61;
	wavBuffer[38] = 0x74;
	wavBuffer[39] = 0x61;
	wavView.setUint32(40, dataBytesLen, true);

	let outPos = 44;
	for (let i = 0; i < sampleCount; i++) {
		wavView.setInt16(outPos, leftOut[i] ?? 0, true);
		wavView.setInt16(outPos + 2, rightOut[i] ?? 0, true);
		outPos += 4;
	}

	const durationSeconds =
		sampleRate > 0 ? Math.round((sampleCount / sampleRate) * 10) / 10 : 0;

	const metadata: XmMetadata = {
		title,
		trackerName,
		channels,
		patternsCount,
		instrumentsCount,
		durationSeconds,
		sampleRate,
	};

	onProgress?.(1.0, "COMPLETE");

	return {
		metadata,
		wavBuffer,
	};
}
