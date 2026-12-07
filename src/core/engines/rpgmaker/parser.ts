/**
 * RPG Maker MV and MZ encrypted asset parser and decrypter.
 *
 * RPG Maker MV/MZ encrypts images (.rpgmvp), OGG audio (.rpgmvo), and M4A audio (.rpgmvm)
 * using a simple 16-byte XOR obfuscation:
 * - Bytes 0..15 (16 bytes): Fake header ("RPGMV\0\0\0...")
 * - Bytes 16..31 (16 bytes): The original file's first 16 bytes XORed with a 16-byte encryption key
 * - Bytes 32..end: Completely unencrypted original file bytes!
 *
 * Because standard PNG files always begin with the identical 16-byte sequence
 * (\x89PNG\r\n\x1a\n\0\0\0\rIHDR), we can deduce the 16-byte key automatically
 * via known-plaintext XOR recovery without needing System.json!
 *
 * OGG audio is recoverable the same way, with one extra step: see
 * `restoreOggHead`.
 */

import { InputError } from "@/core/pipeline/input-error";

export const RPGMV_MAGIC = new Uint8Array([0x52, 0x50, 0x47, 0x4d, 0x56]); // "RPGMV"

export const PNG_HEADER = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
	0x48, 0x44, 0x52,
]);

export const OGG_HEADER = new Uint8Array([0x4f, 0x67, 0x67, 0x53]); // "OggS"

export function parseHexKey(hex: string): Uint8Array {
	const clean = hex.replace(/[^0-9a-fA-F]/g, "");
	if (clean.length !== 32) {
		throw new Error(
			`parseHexKey: Key must be exactly 32 hex characters (16 bytes), got ${clean.length}`,
		);
	}
	const bytes = new Uint8Array(16);
	for (let i = 0; i < 16; i++) {
		bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

/**
 * Validates the 16-byte RPGMV header. `extension` names the file type in the
 * message the user sees.
 */
function validateRpgmvHeader(bytes: Uint8Array, extension: string): void {
	const checked = Math.min(RPGMV_MAGIC.length, bytes.length);
	for (let i = 0; i < checked; i++) {
		if (bytes[i] !== RPGMV_MAGIC[i]) {
			throw new InputError(
				"UNSUPPORTED_INPUT",
				`This is not an RPG Maker MV/MZ encrypted ${extension} file. It does not begin with the RPGMV marker.`,
			);
		}
	}

	if (bytes.length < 32) {
		throw new InputError(
			"CORRUPT_INPUT",
			`This ${extension} file is truncated. An RPG Maker encrypted file is at least 32 bytes long.`,
		);
	}
}

/**
 * The first 14 bytes of the first page of any Ogg stream: capture pattern
 * "OggS", stream structure version 0, header type 0x02 (beginning of stream)
 * and a granule position of 0, because the page holds only codec headers.
 */
const OGG_FIRST_PAGE_PREFIX = new Uint8Array([
	0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0, 0, 0, 0, 0, 0, 0, 0,
]);

let oggCrcLookup: Uint32Array | undefined;

/** Ogg's CRC-32: polynomial 0x04c11db7, MSB first, no reflection, init 0. */
function oggCrcTable(): Uint32Array {
	if (oggCrcLookup) return oggCrcLookup;
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let r = i << 24;
		for (let bit = 0; bit < 8; bit++) {
			r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
		}
		table[i] = r >>> 0;
	}
	oggCrcLookup = table;
	return table;
}

function oggCrcUpdate(
	crc: number,
	bytes: Uint8Array,
	start: number,
	end: number,
): number {
	const table = oggCrcTable();
	let c = crc;
	for (let i = start; i < end; i++) {
		// Bytes 22-25 hold the checksum itself and count as zero.
		const b = i >= 22 && i < 26 ? 0 : (bytes[i] ?? 0);
		c = ((c << 8) ^ (table[((c >>> 24) ^ b) & 0xff] ?? 0)) >>> 0;
	}
	return c;
}

/** The checksum an Ogg page starting at offset 0 should carry. */
export function oggPageCrc(page: Uint8Array, length: number): number {
	return oggCrcUpdate(0, page, 0, length);
}

function readUint32LE(bytes: Uint8Array, at: number): number {
	return (
		((bytes[at] ?? 0) |
			((bytes[at + 1] ?? 0) << 8) |
			((bytes[at + 2] ?? 0) << 16) |
			((bytes[at + 3] ?? 0) << 24)) >>>
		0
	);
}

function hasOggCapture(bytes: Uint8Array, at: number): boolean {
	return (
		bytes[at] === 0x4f &&
		bytes[at + 1] === 0x67 &&
		bytes[at + 2] === 0x67 &&
		bytes[at + 3] === 0x53
	);
}

/**
 * Restores the 16 encrypted bytes at the start of an Ogg file without the key.
 *
 * Fourteen of them are fixed for any first page (`OGG_FIRST_PAGE_PREFIX`).
 * The last two are the low half of the bitstream serial number, which every
 * later page repeats in the clear, so they are copied from the second page.
 * The first page's CRC (bytes 22-25, never encrypted) then proves the
 * restoration exact; if the second page is missing or disagrees, all 65,536
 * values are tried against the CRC instead.
 *
 * `original` is the encrypted file minus its 16-byte RPGMV header. Returns
 * the restored file, or undefined when no candidate matches the checksum.
 */
export function restoreOggHead(original: Uint8Array): Uint8Array | undefined {
	if (original.length < 28) return undefined;

	const out = original.slice();
	out.set(OGG_FIRST_PAGE_PREFIX, 0);

	const segments = out[26] ?? 0;
	if (27 + segments > out.length) return undefined;
	let pageLength = 27 + segments;
	for (let i = 0; i < segments; i++) pageLength += out[27 + i] ?? 0;
	if (pageLength > out.length) return undefined;

	const storedCrc = readUint32LE(out, 22);
	const prefixCrc = oggCrcUpdate(0, out, 0, 14);
	const matches = (lo: number, hi: number): boolean => {
		out[14] = lo;
		out[15] = hi;
		return oggCrcUpdate(prefixCrc, out, 14, pageLength) === storedCrc;
	};

	if (
		hasOggCapture(out, pageLength) &&
		out[pageLength + 16] === out[16] &&
		out[pageLength + 17] === out[17] &&
		matches(out[pageLength + 14] ?? 0, out[pageLength + 15] ?? 0)
	) {
		return out;
	}

	for (let candidate = 0; candidate < 0x10000; candidate++) {
		if (matches(candidate & 0xff, candidate >> 8)) return out;
	}
	return undefined;
}

/** XORs the 16 encrypted bytes with `key` and drops the RPGMV header. */
function decryptWithKey(bytes: Uint8Array, key: Uint8Array): Uint8Array {
	const output = new Uint8Array(bytes.length - 16);
	for (let i = 0; i < 16; i++) {
		output[i] = (bytes[16 + i] ?? 0) ^ (key[i] ?? 0);
	}
	output.set(bytes.subarray(32), 16);
	return output;
}

function containsOggCapture(bytes: Uint8Array, from: number): boolean {
	const end = Math.min(bytes.length - 4, from + 0x10000);
	for (let i = from; i <= end; i++) {
		if (hasOggCapture(bytes, i)) return true;
	}
	return false;
}

/**
 * Validates the RPG Maker MV/MZ file header and returns the decrypted PNG bytes.
 * If customKeyHex is not provided, automatically recovers the key from PNG known plaintext.
 */
export function decryptRpgmvp(
	input: ArrayBuffer,
	customKeyHex?: string,
): ArrayBuffer {
	const bytes = new Uint8Array(input);
	validateRpgmvHeader(bytes, ".rpgmvp");

	let key: Uint8Array;
	if (customKeyHex && customKeyHex.trim().length > 0) {
		key = parseHexKey(customKeyHex);
	} else {
		// Zero-knowledge known-plaintext key deduction:
		// Key[i] = Cipher[16 + i] ^ PNG_HEADER[i]
		key = new Uint8Array(16);
		for (let i = 0; i < 16; i++) {
			const byteVal = bytes[16 + i] ?? 0;
			const pngVal = PNG_HEADER[i] ?? 0;
			key[i] = byteVal ^ pngVal;
		}
	}

	const outputLength = bytes.length - 16;
	const output = new Uint8Array(outputLength);

	for (let i = 0; i < 16; i++) {
		const byteVal = bytes[16 + i] ?? 0;
		const keyVal = key[i] ?? 0;
		output[i] = byteVal ^ keyVal;
	}

	output.set(bytes.subarray(32), 16);
	return output.buffer;
}

/**
 * Decrypts an RPG Maker MV/MZ encrypted OGG audio file (.rpgmvo).
 *
 * No key is needed: the encrypted bytes are restored from the Ogg page
 * structure (`restoreOggHead`). A key, when given, is used first; if it does
 * not produce an Ogg page it is the wrong key, and restoration is used
 * instead.
 */
export function decryptRpgmvo(
	input: ArrayBuffer,
	customKeyHex?: string,
): ArrayBuffer {
	const bytes = new Uint8Array(input);
	validateRpgmvHeader(bytes, ".rpgmvo");

	let keyed: Uint8Array | undefined;
	if (customKeyHex && customKeyHex.trim().length > 0) {
		keyed = decryptWithKey(bytes, parseHexKey(customKeyHex));
		if (hasOggCapture(keyed, 0)) return keyed.buffer as ArrayBuffer;
	}

	const restored = restoreOggHead(bytes.subarray(16));
	if (restored) return restored.buffer as ArrayBuffer;
	if (keyed) return keyed.buffer as ArrayBuffer;

	if (!containsOggCapture(bytes, 32)) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This .rpgmvo file does not contain Ogg audio, so it cannot be turned back into an OGG file.",
		);
	}
	throw new InputError(
		"CORRUPT_INPUT",
		"The first Ogg page of this .rpgmvo file is damaged, so its encrypted header cannot be restored.",
	);
}

/**
 * Decrypts an RPG Maker MV/MZ encrypted M4A audio file (.rpgmvm).
 */
export function decryptRpgmvm(
	input: ArrayBuffer,
	customKeyHex?: string,
): ArrayBuffer {
	const bytes = new Uint8Array(input);
	validateRpgmvHeader(bytes, ".rpgmvm");

	if (!customKeyHex || customKeyHex.trim().length === 0) {
		throw new Error(
			"decryptRpgmvm: The 16-byte encryption key is required to decrypt audio. You can find this key in your game's data/System.json (under 'encryptionKey') or by first decrypting any .rpgmvp image with convrtr.",
		);
	}

	const key = parseHexKey(customKeyHex);
	const outputLength = bytes.length - 16;
	const output = new Uint8Array(outputLength);

	for (let i = 0; i < 16; i++) {
		const byteVal = bytes[16 + i] ?? 0;
		const keyVal = key[i] ?? 0;
		output[i] = byteVal ^ keyVal;
	}

	output.set(bytes.subarray(32), 16);
	return output.buffer;
}
