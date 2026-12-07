import { InputError } from "@/core/pipeline/input-error";
import { looksLikeSilk } from "../silk/parser";

// AMR-NB Magic: "#!AMR\n"
const AMR_NB_MAGIC = new Uint8Array([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]);

// AMR-WB Magic: "#!AMR-WB\n"
const AMR_WB_MAGIC = new Uint8Array([
	0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a,
]);

// AMR-NB frame payload sizes in bytes (excluding 1-byte TOC)
// Modes 0..7 (speech), 8 (SID), 9..11 (EFR SID), 15 (NO_DATA)
const AMR_NB_FRAME_SIZES = [
	12, 13, 15, 17, 19, 20, 26, 31, 5, 5, 5, 5, 0, 0, 0, 0,
];

// AMR-WB frame payload sizes in bytes (excluding 1-byte TOC)
const AMR_WB_FRAME_SIZES = [
	17, 23, 32, 36, 40, 46, 50, 58, 60, 5, 0, 0, 0, 0, 0, 0,
];

// Frame types that may appear in a stored stream (RFC 4867 section 5.3).
// AMR-NB: 0-7 speech, 8 SID, 9-11 other SID types, 15 NO_DATA.
// AMR-WB: 0-8 speech, 9 SID, 14 SPEECH_LOST, 15 NO_DATA.
const AMR_NB_STORABLE_TYPES = new Set([
	0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15,
]);
const AMR_WB_STORABLE_TYPES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 14, 15]);
const AMR_NB_SPEECH_TYPES = 8; // types below this carry speech
const AMR_WB_SPEECH_TYPES = 9;

/** Fewest frames (100 ms) a headerless stream needs before it is trusted. */
const MIN_HEADERLESS_FRAMES = 5;

function matchesMagic(data: Uint8Array, magic: Uint8Array): boolean {
	if (data.length < magic.length) return false;
	for (let i = 0; i < magic.length; i++) {
		if (data[i] !== magic[i]) return false;
	}
	return true;
}

function startsWithAscii(data: Uint8Array, text: string, at = 0): boolean {
	if (data.length < at + text.length) return false;
	for (let i = 0; i < text.length; i++) {
		if (data[at + i] !== text.charCodeAt(i)) return false;
	}
	return true;
}

/**
 * Checks whether `bytes` is a run of stored AMR frames with no file header,
 * as some recorders and chat apps write them. Every table-of-contents byte
 * must have its F bit and padding bits clear and name a frame type that can
 * be stored; nearly all must carry the "frame is good" Q bit; and the frames
 * must tile the file to its end (the final one may be cut short).
 */
export function isHeaderlessAmr(
	bytes: Uint8Array,
	isWideBand: boolean,
): boolean {
	const sizes = isWideBand ? AMR_WB_FRAME_SIZES : AMR_NB_FRAME_SIZES;
	const storable = isWideBand ? AMR_WB_STORABLE_TYPES : AMR_NB_STORABLE_TYPES;
	const speechTypes = isWideBand ? AMR_WB_SPEECH_TYPES : AMR_NB_SPEECH_TYPES;

	let pos = 0;
	let frames = 0;
	let good = 0;
	let speech = 0;

	while (pos < bytes.length) {
		const toc = bytes[pos] ?? 0;
		if ((toc & 0x83) !== 0) return false;
		const frameType = (toc >> 3) & 0x0f;
		if (!storable.has(frameType)) return false;
		const size = sizes[frameType] ?? 0;
		if (pos + 1 + size > bytes.length) break; // final frame cut short
		pos += 1 + size;
		frames++;
		if (toc & 0x04) good++;
		if (frameType < speechTypes) speech++;
	}

	return frames >= MIN_HEADERLESS_FRAMES && good >= frames * 0.9 && speech >= 2;
}

/**
 * Works out which AMR flavour `bytes` holds and where its frames start, or
 * throws an `InputError` explaining what the file is instead.
 */
export function detectAmrLayout(bytes: Uint8Array): {
	isWideBand: boolean;
	offset: number;
	headerless: boolean;
} {
	if (matchesMagic(bytes, AMR_NB_MAGIC)) {
		return {
			isWideBand: false,
			offset: AMR_NB_MAGIC.length,
			headerless: false,
		};
	}
	if (matchesMagic(bytes, AMR_WB_MAGIC)) {
		return { isWideBand: true, offset: AMR_WB_MAGIC.length, headerless: false };
	}
	if (
		startsWithAscii(bytes, "#!AMR_MC1.0\n") ||
		startsWithAscii(bytes, "#!AMR-WB_MC1.0\n")
	) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This is a multichannel AMR file. Only single-channel AMR and AMR-WB files can be converted.",
		);
	}
	if (startsWithAscii(bytes, "#!AMR") && bytes.length < AMR_WB_MAGIC.length) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This AMR file is truncated. It ends inside its header.",
		);
	}
	if (looksLikeSilk(bytes)) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This file is a Silk voice message (as saved by WeChat and QQ), not AMR. Convert it with the Silk to WAV tool.",
		);
	}
	if (startsWithAscii(bytes, "ftyp", 4)) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This file is an MP4 or 3GP container, not a raw AMR stream, so this tool cannot read it.",
		);
	}
	if (isHeaderlessAmr(bytes, false)) {
		return { isWideBand: false, offset: 0, headerless: true };
	}
	if (isHeaderlessAmr(bytes, true)) {
		return { isWideBand: true, offset: 0, headerless: true };
	}
	throw new InputError(
		"UNSUPPORTED_INPUT",
		"This file is not AMR audio. It does not start with the #!AMR or #!AMR-WB signature, and its contents are not AMR or Silk voice frames.",
	);
}

/** What the real decoder is handed, with what is known about it. */
export interface PreparedAmr {
	/** Bytes ffmpeg can open: a raw stream always carries its #!AMR header. */
	bytes: Uint8Array;
	/** File name extension ffmpeg should see, which picks its demuxer. */
	container: "amr" | "3gp";
	format: "AMR-NB" | "AMR-WB" | "3GP";
	/** Frames found in a raw stream (0 for a container, which ffmpeg reads). */
	frameCount: number;
	/** True when the #!AMR header was missing and had to be added. */
	headerAdded: boolean;
}

function concatBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
	const out = new Uint8Array(head.length + tail.length);
	out.set(head, 0);
	out.set(tail, head.length);
	return out;
}

/**
 * Validates an AMR input and readies it for the decoder, without decoding.
 *
 * Decoding is ffmpeg's job (see `./ffmpeg.ts`). This used to "decode" frames
 * with a hand-written synthesis loop that turned the payload bytes into
 * speech-shaped noise, so every genuine AMR file converted to noise while
 * reporting success. What stays here is the part that has to happen before
 * any decoder: telling AMR apart from the files that only carry its
 * extension, and giving a headerless stream the header ffmpeg needs.
 */
export function prepareAmrStream(input: Uint8Array | ArrayBuffer): PreparedAmr {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);

	// Phones record AMR inside 3GP/MP4 as often as raw. ffmpeg reads those
	// containers directly, so they are passed through rather than refused.
	if (startsWithAscii(bytes, "ftyp", 4)) {
		return {
			bytes,
			container: "3gp",
			format: "3GP",
			frameCount: 0,
			headerAdded: false,
		};
	}

	const layout = detectAmrLayout(bytes);
	const frameSizes = layout.isWideBand
		? AMR_WB_FRAME_SIZES
		: AMR_NB_FRAME_SIZES;

	let offset = layout.offset;
	let frameCount = 0;
	while (offset < bytes.length) {
		const toc = bytes[offset] ?? 0;
		const payloadSize = frameSizes[(toc >> 3) & 0x0f] ?? 0;
		if (offset + 1 + payloadSize > bytes.length) break; // cut-short last frame
		offset += 1 + payloadSize;
		frameCount++;
	}

	if (frameCount === 0) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This AMR file has a valid header but no audio frames after it. It is probably truncated.",
		);
	}

	const magic = layout.isWideBand ? AMR_WB_MAGIC : AMR_NB_MAGIC;
	return {
		bytes: layout.headerless ? concatBytes(magic, bytes) : bytes,
		container: "amr",
		format: layout.isWideBand ? "AMR-WB" : "AMR-NB",
		frameCount,
		headerAdded: layout.headerless,
	};
}
