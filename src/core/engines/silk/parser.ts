import { decode } from "silk-wasm";
import { InputError } from "@/core/pipeline/input-error";

export interface SilkMetadata {
	sampleRate: number;
	channels: number;
	durationMs: number;
	wavBytes: Uint8Array;
}

/** "#!SILK_V3" */
const SILK_MAGIC = new Uint8Array([
	0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b, 0x5f, 0x56, 0x33,
]);

/**
 * The only header silk-wasm accepts: WeChat's 0x02 byte followed by the
 * magic. Skype files omit the 0x02, so every stream is rebuilt behind this.
 */
const DECODER_HEADER = new Uint8Array([0x02, ...SILK_MAGIC]);

/**
 * The largest packet a real SILK encoder emits: 100 kbps peak over a 100 ms
 * (five-frame) packet.
 *
 * This bound is load-bearing. silk-wasm's decoder copies each packet into a
 * fixed 3,750-byte stack buffer (three packets of this size, its jitter
 * buffer) without checking the length it read from the file. A length past
 * this smashes the WASM stack, which surfaces as "memory access out of
 * bounds", or as "Cannot read properties of undefined (reading 'call')" once
 * Embind's handle table has been overwritten. Both reproduce by feeding the
 * decoder a stream whose length fields are not real packet lengths.
 */
export const MAX_SILK_PACKET_BYTES = 1250;

/** The 0xFFFF end-of-stream marker the reference Skype encoder writes. */
const TERMINATOR = 0xffff;

/** How far into a file to look for the magic behind a wrapper header. */
const MAGIC_SEARCH_LIMIT = 1024;

/**
 * silk-wasm reads two packets into its jitter buffer before it checks for
 * the end of the stream. With fewer, it reads the terminator as a length of
 * -1 and copies four gigabytes. Padding with empty packets (which decode as
 * concealment) avoids that.
 */
const DECODER_PREROLL_PACKETS = 2;

/** Offset of "#!SILK_V3" within the first kilobyte, or -1. */
export function findSilkMagic(
	bytes: Uint8Array,
	limit = MAGIC_SEARCH_LIMIT,
): number {
	const last = Math.min(limit, bytes.length - SILK_MAGIC.length);
	outer: for (let i = 0; i <= last; i++) {
		for (let j = 0; j < SILK_MAGIC.length; j++) {
			if (bytes[i + j] !== SILK_MAGIC[j]) continue outer;
		}
		return i;
	}
	return -1;
}

/** True when the file carries a Silk v3 header (with or without WeChat's 0x02). */
export function looksLikeSilk(bytes: Uint8Array): boolean {
	return findSilkMagic(bytes) >= 0;
}

export interface SilkPacketScan {
	/** Packets with a valid length that are wholly inside the file. */
	packets: number;
	/** Of those, packets that carry at least one byte. */
	audible: number;
	/** Offset just past the last whole valid packet. */
	end: number;
	/**
	 * Why the walk stopped: the file ended cleanly, it hit the 0xFFFF marker,
	 * a length field was impossible, or the last packet was cut short.
	 */
	stop: "end" | "terminator" | "invalid" | "truncated";
}

/**
 * Walks the length-prefixed packet stream (int16 little-endian length, then
 * the payload) from `start`, stopping at the first length that is not a
 * plausible packet.
 */
export function scanSilkPackets(
	bytes: Uint8Array,
	start: number,
): SilkPacketScan {
	let pos = start;
	let packets = 0;
	let audible = 0;

	for (;;) {
		if (pos === bytes.length) {
			return { packets, audible, end: pos, stop: "end" };
		}
		if (pos + 2 > bytes.length) {
			return { packets, audible, end: pos, stop: "truncated" };
		}
		const length = (bytes[pos] ?? 0) | ((bytes[pos + 1] ?? 0) << 8);
		if (length === TERMINATOR) {
			return { packets, audible, end: pos, stop: "terminator" };
		}
		if (length > MAX_SILK_PACKET_BYTES) {
			return { packets, audible, end: pos, stop: "invalid" };
		}
		if (pos + 2 + length > bytes.length) {
			return { packets, audible, end: pos, stop: "truncated" };
		}
		pos += 2 + length;
		packets++;
		if (length > 0) audible++;
	}
}

export interface PreparedSilkStream {
	/** A stream silk-wasm can decode without reading past a packet. */
	stream: Uint8Array;
	packets: number;
	/** Bytes after the readable audio that are not a clean terminator. */
	skippedBytes: number;
	/** Why the packet walk stopped. */
	stop: SilkPacketScan["stop"];
}

/**
 * Rebuilds a WeChat, QQ, Skype or headerless Silk v3 file into the exact
 * shape silk-wasm needs: `0x02 #!SILK_V3`, packets whose lengths have been
 * checked, enough packets to fill its preroll, and an explicit 0xFFFF
 * terminator so its end-of-stream read never runs past the buffer.
 *
 * Throws `InputError` when the bytes are not Silk at all, or are Silk with no
 * readable audio.
 */
export function prepareSilkStream(raw: Uint8Array): PreparedSilkStream {
	const magicAt = findSilkMagic(raw);

	let start: number;
	let scan: SilkPacketScan;

	if (magicAt >= 0) {
		start = magicAt + SILK_MAGIC.length;
		scan = scanSilkPackets(raw, start);
		if (scan.audible === 0) {
			throw new InputError(
				"CORRUPT_INPUT",
				"This Silk voice file has a valid header but no readable audio after it. It is probably truncated or damaged.",
			);
		}
	} else {
		// No header. Accept the bytes only if they are a clean packet stream to
		// the very end, so a renamed MP3 or AMR is never fed to the decoder.
		start = 0;
		scan = scanSilkPackets(raw, 0);
		const cleanEnd =
			scan.stop === "end" ||
			(scan.stop === "terminator" && scan.end + 2 === raw.length);
		if (!cleanEnd || scan.audible < 2) {
			throw new InputError(
				"UNSUPPORTED_INPUT",
				"This file is not Silk v3 audio. Silk voice messages from WeChat, QQ and Skype start with a #!SILK_V3 header, and this file has neither that header nor a valid Silk packet stream.",
			);
		}
	}

	const body = raw.subarray(start, scan.end);
	const padding = Math.max(0, DECODER_PREROLL_PACKETS - scan.packets) * 2; // empty packets
	const stream = new Uint8Array(
		DECODER_HEADER.length + body.length + padding + 2,
	);
	stream.set(DECODER_HEADER, 0);
	stream.set(body, DECODER_HEADER.length);
	// Padding bytes are already zero: each pair is a zero-length packet.
	stream[stream.length - 2] = 0xff;
	stream[stream.length - 1] = 0xff;

	const trailing = raw.length - scan.end;
	const skippedBytes =
		scan.stop === "terminator" ? Math.max(0, trailing - 2) : trailing;

	return { stream, packets: scan.packets, skippedBytes, stop: scan.stop };
}

/**
 * Returns the decoder-ready stream for a Silk file. Kept for callers that
 * only need the bytes; see `prepareSilkStream`.
 */
export function normalizeSilkBytes(rawBytes: Uint8Array): Uint8Array {
	return prepareSilkStream(rawBytes).stream;
}

/**
 * Synthesizes a standard 44-byte RIFF WAV container holding 16-bit linear PCM audio.
 */
export function createWavFromPcm(
	pcmBytes: Uint8Array,
	sampleRate = 24000,
	channels = 1,
): Uint8Array {
	const bitDepth = 16;
	const byteRate = (sampleRate * channels * bitDepth) / 8;
	const blockAlign = (channels * bitDepth) / 8;
	const wavHeader = new Uint8Array(44);
	const view = new DataView(wavHeader.buffer);

	// "RIFF" chunk descriptor
	wavHeader[0] = 0x52; // 'R'
	wavHeader[1] = 0x49; // 'I'
	wavHeader[2] = 0x46; // 'F'
	wavHeader[3] = 0x46; // 'F'
	view.setUint32(4, 36 + pcmBytes.length, true);

	// "WAVE" format
	wavHeader[8] = 0x57; // 'W'
	wavHeader[9] = 0x41; // 'A'
	wavHeader[10] = 0x56; // 'V'
	wavHeader[11] = 0x45; // 'E'

	// "fmt " subchunk
	wavHeader[12] = 0x66; // 'f'
	wavHeader[13] = 0x6d; // 'm'
	wavHeader[14] = 0x74; // 't'
	wavHeader[15] = 0x20; // ' '
	view.setUint32(16, 16, true); // Subchunk1Size (16 for PCM)
	view.setUint16(20, 1, true); // AudioFormat (1 = PCM)
	view.setUint16(22, channels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, byteRate, true);
	view.setUint16(32, blockAlign, true);
	view.setUint16(34, bitDepth, true);

	// "data" subchunk
	wavHeader[36] = 0x64; // 'd'
	wavHeader[37] = 0x61; // 'a'
	wavHeader[38] = 0x74; // 't'
	wavHeader[39] = 0x61; // 'a'
	view.setUint32(40, pcmBytes.length, true);

	const fullWav = new Uint8Array(44 + pcmBytes.length);
	fullWav.set(wavHeader, 0);
	fullWav.set(pcmBytes, 44);
	return fullWav;
}

export interface DecodedSilk {
	/** Mono 16-bit little-endian PCM. */
	pcm: Uint8Array;
	sampleRate: number;
	durationMs: number;
	/** Set when part of the file could not be read and was left out. */
	notice?: string;
}

/**
 * Decodes a Silk v3 file to mono 16-bit PCM at `sampleRate`.
 *
 * silk-wasm's `decode` builds a fresh WASM instance for every call, so
 * concurrent decodes never share memory and a crash cannot poison the next
 * file; the crashes seen in production came from the stream, not from
 * concurrency.
 */
export async function decodeSilk(
	fileBytes: Uint8Array,
	sampleRate = 24000,
): Promise<DecodedSilk> {
	const prepared = prepareSilkStream(fileBytes);
	const decoded = await decode(prepared.stream, sampleRate);

	if (decoded.data.length === 0) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This Silk voice file decoded to no audio. It is probably damaged.",
		);
	}

	const notice =
		prepared.stop === "invalid" && prepared.skippedBytes > 0
			? `The last ${prepared.skippedBytes} bytes of this file are not valid Silk audio and were left out.`
			: undefined;

	return {
		pcm: decoded.data,
		sampleRate,
		durationMs: decoded.duration,
		notice,
	};
}

/**
 * Parses and decodes a Skype, WeChat, or QQ Silk v3 voice memo into a playable RIFF WAV file.
 */
export async function parseSilk(
	fileBytes: Uint8Array,
	sampleRate = 24000,
): Promise<SilkMetadata> {
	const decoded = await decodeSilk(fileBytes, sampleRate);
	const wavBytes = createWavFromPcm(decoded.pcm, sampleRate, 1);

	return {
		sampleRate,
		channels: 1,
		durationMs: decoded.durationMs,
		wavBytes,
	};
}

/**
 * Main conversion entry point for Silk v3 (.silk / .slk) to WAV conversion.
 */
export async function convertSilkToWav(
	input: ArrayBuffer,
	onProgress?: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): Promise<ArrayBuffer> {
	onProgress?.(0.1, "Normalizing Silk v3 header & framing...");
	const decoded = await decodeSilk(new Uint8Array(input), 24000);
	if (decoded.notice) onNotice?.(decoded.notice);

	onProgress?.(
		0.6,
		`Decoded ${Math.round(decoded.durationMs)}ms Silk speech at ${decoded.sampleRate}Hz...`,
	);
	onProgress?.(0.9, "Synthesizing lossless 16-bit Linear PCM WAV audio...");
	const wavBytes = createWavFromPcm(decoded.pcm, decoded.sampleRate, 1);

	onProgress?.(1.0, "Complete");
	return wavBytes.buffer.slice(
		wavBytes.byteOffset,
		wavBytes.byteOffset + wavBytes.byteLength,
	) as ArrayBuffer;
}
