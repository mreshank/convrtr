import { InputError } from "@/core/pipeline/input-error";

/**
 * Wallpaper Engine package (.pkg) reader.
 *
 * Layout, as read by RePKG's PackageReader (all integers little-endian
 * int32, strings length-prefixed with no terminator):
 *
 *   magic_len u32 | magic ("PKGV0001", "PKGV0019", ...)
 *   entry_count u32
 *   entry_count x { name_len u32 | name | offset u32 | size u32 }
 *   file data
 *
 * Entry offsets are relative to the end of that header, not to the start of
 * the file. The layout has not changed across package versions; only the
 * number in the magic moves.
 *
 * The first version of this parser read the magic as eight bare bytes at
 * offset 0. Those bytes are actually the length prefix `08 00 00 00`
 * followed by "PKGV", which is why the failure reports said "got PKGV"
 * (with four invisible control characters in front): every real package
 * was rejected, whatever its version.
 */

export interface PkgFileEntry {
	name: string;
	offset: number;
	size: number;
}

const MAGIC = /^PKGV\d{4}$/;
/** RePKG caps the magic at 32 bytes and entry names at 255. */
const MAX_MAGIC = 32;
const MAX_NAME = 255;

const notPkg = () =>
	new InputError(
		"UNSUPPORTED_INPUT",
		"This file is not a Wallpaper Engine package. A Wallpaper Engine .pkg starts with a PKGV header.",
	);

const truncated = () =>
	new InputError(
		"CORRUPT_INPUT",
		"This Wallpaper Engine package ends in the middle of its file list. It is probably damaged or was not fully downloaded.",
	);

export function parsePkgEntries(input: ArrayBuffer): {
	version: string;
	entries: PkgFileEntry[];
	bytes: Uint8Array;
} {
	const bytes = new Uint8Array(input);
	const view = new DataView(input);
	const latin1 = (start: number, length: number) =>
		String.fromCharCode(...bytes.subarray(start, start + length));

	if (bytes.length < 8) throw notPkg();
	const magicLength = view.getUint32(0, true);
	if (magicLength === 0 || magicLength > MAX_MAGIC) throw notPkg();
	if (4 + magicLength + 4 > bytes.length) throw notPkg();
	const version = latin1(4, magicLength);
	if (!MAGIC.test(version)) throw notPkg();

	let cursor = 4 + magicLength;
	const entryCount = view.getUint32(cursor, true);
	cursor += 4;
	// Smallest entry: empty name, offset, size.
	if (entryCount * 12 > bytes.length - cursor) throw truncated();

	const decoder = new TextDecoder();
	const raw: PkgFileEntry[] = [];
	for (let i = 0; i < entryCount; i++) {
		if (cursor + 4 > bytes.length) throw truncated();
		const nameLength = view.getUint32(cursor, true);
		cursor += 4;
		if (nameLength > MAX_NAME * 4) {
			throw new InputError(
				"CORRUPT_INPUT",
				"This Wallpaper Engine package's file list is damaged.",
			);
		}
		if (cursor + nameLength + 8 > bytes.length) throw truncated();
		const name = decoder.decode(bytes.subarray(cursor, cursor + nameLength));
		cursor += nameLength;
		const offset = view.getUint32(cursor, true);
		const size = view.getUint32(cursor + 4, true);
		cursor += 8;
		raw.push({ name, offset, size });
	}

	// Offsets count from the end of the header just read.
	const dataStart = cursor;
	const entries = raw.map((entry) => ({
		...entry,
		offset: dataStart + entry.offset,
	}));
	return { version, entries, bytes };
}

/**
 * Extracts the MP4 video from a Wallpaper Engine package. If a package holds
 * more than one, the largest is taken as the main video.
 */
export function extractPkgVideo(input: ArrayBuffer): ArrayBuffer {
	const { entries, bytes } = parsePkgEntries(input);

	const videos = entries
		.filter((e) => e.name.toLowerCase().endsWith(".mp4"))
		.sort((a, b) => b.size - a.size);
	const video = videos[0];
	if (!video) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This Wallpaper Engine package contains no MP4 video. It is probably a scene or web wallpaper, which is built from images, models and scripts rather than a video.",
		);
	}

	if (video.offset + video.size > bytes.length) {
		throw new InputError(
			"CORRUPT_INPUT",
			"The video in this Wallpaper Engine package runs past the end of the file. The package was probably not fully downloaded.",
		);
	}

	return input.slice(video.offset, video.offset + video.size);
}
