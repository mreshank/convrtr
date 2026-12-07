import { Zip, ZipPassThrough, type Zippable, zipSync } from "fflate";
import { InputError } from "@/core/pipeline/input-error";
import type { OutputSink } from "../types";

/**
 * Godot Engine pack (.pck) reader.
 *
 * Header layout by pack format version, all little-endian, as read by
 * `PackedSourcePCK::try_open_pack` in core/io/file_access_pack.cpp:
 *
 *   all       "GDPC" | format_version u32 | ver_major, ver_minor, ver_patch u32
 *   v0, v1    reserved u32[16]                              (Godot 2 and 3)
 *   v2        pack_flags u32 | file_base u64 | reserved u32[16]   (Godot 4.0-4.3)
 *   v3        pack_flags u32 | file_base u64 | dir_offset u64 | reserved u32[16]
 *                                                                (Godot 4.4+)
 *
 * The directory (file_count u32, then one entry per file) follows the header
 * in v0-v2; in v3 it lives at `dir_offset`, after the file data. Entries are
 *
 *   path_len u32 | path (UTF-8, NUL-padded to path_len) | offset u64 |
 *   size u64 | md5[16] | flags u32 (v2+ only)
 *
 * File offsets are relative to the start of the pack in v0/v1 and to
 * `file_base` in v2+. In v3 (always) and in v2 with PACK_REL_FILEBASE,
 * `file_base` and `dir_offset` are themselves relative to the start of the
 * pack. For a standalone .pck the pack starts at byte 0, so both readings
 * agree.
 *
 * The first version of this parser read every v2+ pack as v2. A Godot 4.4+
 * pack has an extra u64 before the reserved block and its directory at the
 * end of the file, so the "file count" it read was a reserved zero.
 */

const MAGIC = 0x43504447; // "GDPC" read as little-endian u32

const PACK_DIR_ENCRYPTED = 1 << 0;
/** Godot 4.4+: file data stored outside the .pck. Bit position not verified. */
const PACK_SPARSE_BUNDLE = 1 << 2;
const PACK_FILE_ENCRYPTED = 1 << 0;
/** Godot 4.4+ patch packs: the entry deletes a file rather than adding one. */
const PACK_FILE_REMOVAL = 1 << 1;

/** ZIP without ZIP64 (fflate writes none) caps both of these. */
const ZIP_MAX_ENTRIES = 0xffff;
const ZIP_MAX_BYTES = 0xffffffff;

/** Random-access reads over either an in-memory buffer or a lazily read Blob. */
export interface ByteSource {
	readonly size: number;
	read(offset: number, length: number): Promise<Uint8Array>;
}

export function bufferSource(buffer: ArrayBuffer): ByteSource {
	const bytes = new Uint8Array(buffer);
	return {
		size: bytes.length,
		// A view, never a copy: on the buffered path the whole file is
		// already resident and the ZIP is built from these views directly.
		read: async (offset, length) =>
			bytes.subarray(offset, Math.min(bytes.length, offset + length)),
	};
}

export function blobSource(blob: Blob): ByteSource {
	return {
		size: blob.size,
		read: async (offset, length) =>
			new Uint8Array(
				await blob
					.slice(offset, Math.min(blob.size, offset + length))
					.arrayBuffer(),
			),
	};
}

function truncated(): InputError {
	return new InputError(
		"CORRUPT_INPUT",
		"This Godot pack ends in the middle of its file list. It is probably damaged or was not fully downloaded.",
	);
}

/** Sequential little-endian reads, fetching the source a window at a time. */
class Cursor {
	private window: Uint8Array = new Uint8Array(0);
	private windowStart = 0;

	constructor(
		private readonly source: ByteSource,
		public position: number,
	) {}

	private async ensure(length: number): Promise<number> {
		const start = this.position - this.windowStart;
		if (start >= 0 && start + length <= this.window.length) return start;
		if (this.position + length > this.source.size) throw truncated();
		this.window = await this.source.read(
			this.position,
			Math.max(length, 1 << 20),
		);
		this.windowStart = this.position;
		return 0;
	}

	async bytes(length: number): Promise<Uint8Array> {
		const at = await this.ensure(length);
		this.position += length;
		return this.window.subarray(at, at + length);
	}

	async u32(): Promise<number> {
		const at = await this.ensure(4);
		this.position += 4;
		const w = this.window;
		return (
			((w[at] ?? 0) |
				((w[at + 1] ?? 0) << 8) |
				((w[at + 2] ?? 0) << 16) |
				((w[at + 3] ?? 0) << 24)) >>>
			0
		);
	}

	/** Exact up to 2^53, which is far beyond any file a browser can open. */
	async u64(): Promise<number> {
		const low = await this.u32();
		const high = await this.u32();
		return high * 2 ** 32 + low;
	}

	skip(length: number) {
		this.position += length;
	}
}

export type PckEntry = { path: string; offset: number; size: number };

export type PckDirectory = {
	formatVersion: number;
	engineVersion: string;
	/** Files that can be extracted, keyed by their path inside the ZIP. */
	entries: Map<string, PckEntry>;
	/** Listed files, including the ones that could not be extracted. */
	listed: number;
	encrypted: number;
	outOfRange: number;
	sparse: boolean;
};

/** Removes `res://`, padding NULs and anything that would escape the ZIP. */
function cleanPath(raw: string, index: number): string {
	const nul = raw.indexOf("\0");
	const path = (nul === -1 ? raw : raw.slice(0, nul))
		.replace(/^res:\/\//i, "")
		.replace(/\\/g, "/")
		.split("/")
		.filter((part) => part !== "" && part !== "." && part !== "..")
		.join("/");
	return path || `asset_${index}.bin`;
}

/** Reads the header and file directory without touching any file data. */
export async function readPckDirectory(
	source: ByteSource,
): Promise<PckDirectory> {
	const notPck = new InputError(
		"UNSUPPORTED_INPUT",
		"This file is not a Godot pack. A .pck file starts with the GDPC signature.",
	);
	if (source.size < 4) throw notPck;

	const head = new Cursor(source, 0);
	if ((await head.u32()) !== MAGIC) throw notPck;
	if (source.size < 24) throw truncated();

	const formatVersion = await head.u32();
	const major = await head.u32();
	const minor = await head.u32();
	const patch = await head.u32();
	const engineVersion = `${major}.${minor}.${patch}`;

	if (formatVersion > 3) {
		// A real pack this reader is too old for. Reported as an engine
		// failure, not a bad file, so a new Godot release shows up in reports.
		throw new Error(
			`This pack was made with Godot ${engineVersion} (pack format ${formatVersion}), which this tool cannot read yet.`,
		);
	}

	const packStart = 0;
	let fileBase = packStart;
	let directory = new Cursor(source, 0);
	let flags = 0;

	if (formatVersion <= 1) {
		head.skip(16 * 4);
		directory = head;
	} else {
		flags = await head.u32();
		fileBase = packStart + (await head.u64());
		if (formatVersion === 3) {
			const dirOffset = packStart + (await head.u64());
			if (dirOffset + 4 > source.size) {
				throw new InputError(
					"CORRUPT_INPUT",
					"This Godot pack's file list lies past the end of the file. It was probably not fully downloaded.",
				);
			}
			directory = new Cursor(source, dirOffset);
		} else {
			head.skip(16 * 4);
			directory = head;
		}
	}

	if (flags & PACK_DIR_ENCRYPTED) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This Godot pack's file list is encrypted with the game's private key, so its files cannot be extracted.",
		);
	}

	const fileCount = await directory.u32();
	// Smallest possible entry: empty path, offset, size, md5 (+ flags).
	const minEntry = 4 + 8 + 8 + 16 + (formatVersion >= 2 ? 4 : 0);
	if (fileCount * minEntry > source.size - directory.position) {
		throw new InputError(
			"CORRUPT_INPUT",
			`This Godot pack claims ${fileCount} files, more than the file can hold. It is probably damaged.`,
		);
	}

	const entries = new Map<string, PckEntry>();
	let encrypted = 0;
	let outOfRange = 0;
	const utf8 = new TextDecoder();

	for (let i = 0; i < fileCount; i++) {
		const pathLength = await directory.u32();
		if (pathLength > 0x10000) {
			throw new InputError(
				"CORRUPT_INPUT",
				"This Godot pack's file list is damaged.",
			);
		}
		const path = cleanPath(utf8.decode(await directory.bytes(pathLength)), i);
		const offset = await directory.u64();
		const size = await directory.u64();
		directory.skip(16); // md5
		const entryFlags = formatVersion >= 2 ? await directory.u32() : 0;

		if (entryFlags & PACK_FILE_REMOVAL) {
			entries.delete(path);
			continue;
		}
		if (entryFlags & PACK_FILE_ENCRYPTED) {
			encrypted++;
			continue;
		}
		const start = fileBase + offset;
		if (start + size > source.size) {
			outOfRange++;
			continue;
		}
		// Later entries replace earlier ones, as they do when Godot loads it.
		entries.set(path, { path, offset: start, size });
	}

	return {
		formatVersion,
		engineVersion,
		entries,
		listed: fileCount,
		encrypted,
		outOfRange,
		sparse: (flags & PACK_SPARSE_BUNDLE) !== 0,
	};
}

/**
 * Turns "nothing could be extracted" into the specific reason, and reports
 * partial skips as a notice next to the result.
 */
function checkExtractable(
	dir: PckDirectory,
	onNotice?: (message: string) => void,
): void {
	if (dir.listed === 0) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This Godot pack contains no files to extract.",
		);
	}
	if (dir.entries.size === 0) {
		if (dir.encrypted > 0 && dir.outOfRange === 0) {
			throw new InputError(
				"UNSUPPORTED_INPUT",
				"Every file in this Godot pack is encrypted with the game's private key, so none can be extracted.",
			);
		}
		if (dir.sparse) {
			throw new InputError(
				"UNSUPPORTED_INPUT",
				"This Godot pack is a sparse bundle: it lists the game's files but stores them outside the .pck, so there is nothing inside it to extract.",
			);
		}
		throw new InputError(
			"CORRUPT_INPUT",
			"None of the files listed in this Godot pack are inside the file. It is probably damaged or was not fully downloaded.",
		);
	}

	// Data plus local header, data descriptor and central directory record
	// (names appear twice); 128 bytes per entry covers the fixed fields.
	let archiveBytes = 0;
	for (const entry of dir.entries.values()) {
		archiveBytes += entry.size + 2 * entry.path.length * 3 + 128;
	}
	if (dir.entries.size > ZIP_MAX_ENTRIES || archiveBytes > ZIP_MAX_BYTES) {
		throw new Error(
			`This Godot pack holds ${dir.entries.size} files totalling ${(archiveBytes / 1024 ** 3).toFixed(1)} GB, more than a standard ZIP can store (65,535 files or 4 GB).`,
		);
	}

	if (dir.encrypted > 0) {
		onNotice?.(
			`${dir.encrypted} encrypted files were left out. They can only be opened with the game's private key.`,
		);
	}
	if (dir.outOfRange > 0) {
		onNotice?.(
			`${dir.outOfRange} files point past the end of the pack and were left out. The pack may be incomplete.`,
		);
	}
}

/**
 * Extracts every file in an in-memory Godot pack into a ZIP.
 *
 * Entries are stored, not deflated. A pack is itself uncompressed and most of
 * its bulk is imported resources (.ctex, .oggvorbisstr, .scn) that deflate
 * poorly, so compressing would spend minutes of CPU on a large game to
 * save little, and would hold a second, compressed copy of every file.
 */
export async function extractPckToZip(
	input: ArrayBuffer,
	onProgress?: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): Promise<ArrayBuffer> {
	const source = bufferSource(input);
	onProgress?.(0.1, "INDEX");
	const dir = await readPckDirectory(source);
	checkExtractable(dir, onNotice);

	onProgress?.(0.3, "UNPACK");
	const bytes = new Uint8Array(input);
	const files: Zippable = {};
	for (const { path, offset, size } of dir.entries.values()) {
		files[path] = [bytes.subarray(offset, offset + size), { level: 0 }];
	}

	onProgress?.(0.6, "ZIP");
	const zipped = zipSync(files);
	onProgress?.(1, "COMPLETE");

	// zipSync allocates exactly the archive; returning its buffer avoids a
	// second full-size copy, which on a 2 GB pack is the difference between
	// fitting in memory and not.
	return zipped.byteOffset === 0 &&
		zipped.byteLength === zipped.buffer.byteLength
		? (zipped.buffer as ArrayBuffer)
		: zipped.slice().buffer;
}

const STREAM_CHUNK = 4 << 20; // 4 MiB

/**
 * Extracts a Godot pack straight from a Blob to an output sink.
 *
 * Reads the header and directory, then copies each file through in bounded
 * slices, so peak memory is a few chunks whatever the pack size. The ZIP is
 * written strictly forwards (fflate's streaming writer uses data
 * descriptors), so each chunk's position is just the running total.
 */
export async function streamPckToZip(
	input: Blob,
	onProgress: (ratio: number, phase: string) => void,
	sink: OutputSink,
	onNotice?: (message: string) => void,
): Promise<void> {
	const source = blobSource(input);
	onProgress(0.02, "INDEX");
	const dir = await readPckDirectory(source);
	checkExtractable(dir, onNotice);

	let totalBytes = 0;
	for (const entry of dir.entries.values()) totalBytes += entry.size;

	const writer = sink.getWriter();
	const pending: Uint8Array[] = [];
	let zipError: Error | null = null;
	let position = 0;
	const zip = new Zip((error, chunk) => {
		if (error) zipError = error;
		else pending.push(chunk);
	});

	const flush = async () => {
		if (zipError) throw zipError;
		while (pending.length > 0) {
			const data = pending.shift() as Uint8Array<ArrayBuffer>;
			await writer.write({ type: "write", data, position });
			position += data.byteLength;
		}
	};

	try {
		let copied = 0;
		for (const { path, offset, size } of dir.entries.values()) {
			const file = new ZipPassThrough(path);
			zip.add(file);
			if (size === 0) {
				file.push(new Uint8Array(0), true);
			}
			for (let at = 0; at < size; at += STREAM_CHUNK) {
				const length = Math.min(STREAM_CHUNK, size - at);
				const chunk = await source.read(offset + at, length);
				if (chunk.length !== length) throw truncated();
				file.push(chunk, at + length >= size);
				await flush();
				copied += length;
				onProgress(0.05 + 0.93 * (copied / Math.max(1, totalBytes)), "UNPACK");
			}
			await flush();
		}
		zip.end();
		await flush();
		await writer.close();
		onProgress(1, "COMPLETE");
	} catch (error) {
		await writer.abort(error).catch(() => {});
		throw error;
	} finally {
		writer.releaseLock();
	}
}
