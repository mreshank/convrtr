import type { SqlJsDatabase } from "sql.js";
import { InputError } from "@/core/pipeline/input-error";
import { loadSqlJs } from "../sqlite/parser";

/**
 * Clip Studio Paint (.clip) canvas preview extractor.
 *
 * A .clip file is a chunk container, all sizes big-endian u64:
 *
 *   "CSFCHUNK" | file size | header size (24)
 *   then chunks: "CHNK" + 4-char type | data size | data
 *
 * with types `Head` (file info), `Exta` (one per external data block: layer
 * pixels, compressed separately), `SQLi` (an SQLite 3 database holding the
 * document structure) and `Foot` (empty terminator). The flattened preview
 * Clip Studio Paint renders on save is a PNG blob in the database's
 * `CanvasPreview` table.
 *
 * The first version of this parser expected the file to *be* an SQLite
 * database and checked for its header at byte 0, so every real .clip file
 * failed. It also scanned raw bytes for PNG signatures, which cannot work
 * once the database is involved: SQLite splits any blob larger than a page
 * across overflow pages, interleaving page pointers with the image bytes.
 * The database is now opened with sql.js and the blob read through SQL.
 */

const CSF_MAGIC = "CSFCHUNK";
const SQLITE_MAGIC = "SQLite format 3\0";
const CHUNK_SQLITE = "CHNKSQLi";
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function ascii(bytes: Uint8Array, at: number, length: number): string {
	return String.fromCharCode(...bytes.subarray(at, at + length));
}

function readU64BE(view: DataView, at: number): number {
	return view.getUint32(at, false) * 2 ** 32 + view.getUint32(at + 4, false);
}

function indexOfAscii(bytes: Uint8Array, needle: string, from = 0): number {
	const first = needle.charCodeAt(0);
	for (let i = bytes.indexOf(first, from); i !== -1; ) {
		if (ascii(bytes, i, needle.length) === needle) return i;
		i = bytes.indexOf(first, i + 1);
	}
	return -1;
}

/**
 * The database's own idea of its size (page size x page count), used when
 * the chunk structure cannot be trusted. Zero if the header does not say.
 */
function sqliteLength(bytes: Uint8Array, at: number): number {
	if (at + 100 > bytes.length) return 0;
	const view = new DataView(bytes.buffer, bytes.byteOffset + at, 100);
	const rawPageSize = view.getUint16(16, false);
	const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
	const pageCount = view.getUint32(28, false);
	return pageSize * pageCount;
}

/**
 * Finds the embedded SQLite database.
 *
 * Walks the chunk list first, which is exact. If the walk breaks (an odd
 * size, a damaged chunk in front of the database), falls back to searching
 * for the SQLi chunk tag and finally for the SQLite header itself, so that
 * damage elsewhere in the file does not stop the preview being recovered.
 */
export function locateClipDatabase(bytes: Uint8Array): Uint8Array {
	if (bytes.length >= 16 && ascii(bytes, 0, 16) === SQLITE_MAGIC) {
		return bytes;
	}
	if (bytes.length < 24 || ascii(bytes, 0, 8) !== CSF_MAGIC) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This file is not a Clip Studio Paint file. A .clip file starts with the CSFCHUNK signature.",
		);
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

	let at = 24;
	while (at + 16 <= bytes.length) {
		const tag = ascii(bytes, at, 8);
		if (!tag.startsWith("CHNK")) break;
		const size = readU64BE(view, at + 8);
		const start = at + 16;
		if (start + size > bytes.length) break;
		if (tag === CHUNK_SQLITE) return bytes.subarray(start, start + size);
		at = start + size;
	}

	const tagAt = indexOfAscii(bytes, CHUNK_SQLITE, 24);
	if (tagAt !== -1 && tagAt + 16 <= bytes.length) {
		const start = tagAt + 16;
		const size = readU64BE(view, tagAt + 8);
		if (
			start + size <= bytes.length &&
			ascii(bytes, start, 16) === SQLITE_MAGIC
		) {
			return bytes.subarray(start, start + size);
		}
	}

	const dbAt = indexOfAscii(bytes, SQLITE_MAGIC, 24);
	if (dbAt !== -1) {
		const length = sqliteLength(bytes, dbAt);
		const end =
			length > 0 && dbAt + length <= bytes.length
				? dbAt + length
				: bytes.length;
		return bytes.subarray(dbAt, end);
	}

	throw new InputError(
		"CORRUPT_INPUT",
		"This Clip Studio Paint file has no readable document database. It is probably damaged or was not fully saved.",
	);
}

function isPng(value: unknown): value is Uint8Array {
	return (
		value instanceof Uint8Array &&
		value.length > PNG_SIGNATURE.length &&
		PNG_SIGNATURE.every((byte, i) => value[i] === byte)
	);
}

/**
 * Extracts the flattened canvas preview PNG from a .clip file.
 */
export async function extractClipPreview(
	input: ArrayBuffer,
): Promise<ArrayBuffer> {
	const database = locateClipDatabase(new Uint8Array(input));

	const SQL = await loadSqlJs();
	let db: SqlJsDatabase;
	let rows: unknown[][];
	try {
		db = new SQL.Database(database);
	} catch {
		throw new InputError(
			"CORRUPT_INPUT",
			"This Clip Studio Paint file's document database could not be opened. The file is probably damaged.",
		);
	}

	try {
		const tables = db.exec(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'CanvasPreview'",
		);
		if (!tables[0]?.values.length) {
			throw new InputError(
				"UNSUPPORTED_INPUT",
				"This Clip Studio Paint file has no stored canvas preview, so there is no flattened image to extract.",
			);
		}
		// Every column, not just ImageData: the blob is recognised by its PNG
		// signature, so a renamed column in some release does not break this.
		rows = db.exec("SELECT * FROM CanvasPreview")[0]?.values ?? [];
	} catch (error) {
		if (error instanceof InputError) throw error;
		throw new InputError(
			"CORRUPT_INPUT",
			"This Clip Studio Paint file's document database is damaged, so its canvas preview could not be read.",
		);
	} finally {
		db.close();
	}

	const blobs = rows
		.flat()
		.filter((v): v is Uint8Array => v instanceof Uint8Array);
	const pngs = blobs.filter(isPng).sort((a, b) => b.length - a.length);
	const best = pngs[0];
	if (!best) {
		if (blobs.length > 0) {
			// A preview exists but in an encoding this tool does not expect;
			// an engine failure, so the report reaches us.
			throw new Error(
				"This Clip Studio Paint file stores its canvas preview in a format other than PNG, which this tool cannot extract yet.",
			);
		}
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This Clip Studio Paint file has no stored canvas preview, so there is no flattened image to extract.",
		);
	}

	return best.slice().buffer;
}
