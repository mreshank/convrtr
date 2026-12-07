import { zipSync } from "fflate";
import { InputError } from "@/core/pipeline/input-error";

export interface ChmMetadata {
	version: number;
	title?: string;
	extractedFilesCount: number;
	fileList: string[];
	zipBytes: Uint8Array;
}

export interface ChmFileEntry {
	name: string;
	section: number;
	offset: number;
	length: number;
}

/**
 * Where the parts of an ITSF container live.
 *
 * The fixed header is 0x38 bytes in every version and is followed by the
 * header section table: offset and length (two little-endian qwords each) of
 * header section 0 and header section 1. Section 0 is a small 0x18-byte block
 * that starts `FE 01 00 00` and holds the file size. Section 1 is the
 * directory, the block that starts `ITSP`.
 *
 * Version 3 adds one more qword at 0x58, the offset of content section 0,
 * which makes its header 0x60 bytes. Version 2 headers stop at 0x58, and
 * content section 0 starts right after the last directory chunk instead.
 */
export interface ItsfLayout {
	version: number;
	headerLength: number;
	directoryOffset: number;
	directoryLength: number;
	/** Null for version 2, which has to derive it from the directory. */
	contentOffset: number | null;
}

/** The header section table starts right after the fixed ITSF header. */
const SECTION_TABLE = 0x38;
/** Version 2 header: fixed header plus the four-qword section table. */
const ITSF_V2_HEADER_LENGTH = 0x58;
/** Version 3 header: version 2 plus the content section 0 offset. */
const ITSF_V3_HEADER_LENGTH = 0x60;
/** The ITSP directory header that precedes the directory chunks. */
const ITSP_HEADER_LENGTH = 0x54;
/** Real CHM directory chunks are 4 KiB; anything wildly off is not a CHM. */
const MAX_CHUNK_SIZE = 1 << 20;

/** 7-Zip handles CHM files of any size the browser can hold. */
const MAX_SEVEN_ZIP_BYTES = 500_000_000;

/**
 * Reads an ENCINT (variable-length encoded integer) from a Uint8Array.
 *
 * Multiplies rather than shifting, so offsets past 2 GiB do not wrap negative.
 */
export function readEncInt(bytes: Uint8Array, ptr: { pos: number }): number {
	let result = 0;
	while (ptr.pos < bytes.length) {
		const b = bytes[ptr.pos++] ?? 0;
		result = result * 128 + (b & 0x7f);
		if ((b & 0x80) === 0) break;
	}
	return result;
}

function readU64(view: DataView, offset: number): number {
	return (
		view.getUint32(offset, true) + view.getUint32(offset + 4, true) * 2 ** 32
	);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
	return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/**
 * Reads the ITSF header and its header section table.
 *
 * The directory offset is header section 1 (0x48). The previous parser read
 * 0x38, which is header section 0, so every real CHM failed with
 * "Expected 'ITSP'" and the byte it printed was section 0's `FE` marker.
 */
export function readItsfLayout(fileBytes: Uint8Array): ItsfLayout {
	if (fileBytes.length < 4 || ascii(fileBytes, 0, 4) !== "ITSF") {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This file is not a Microsoft Compiled HTML Help (.chm) file. CHM files start with the ITSF signature, and this one does not.",
		);
	}
	if (fileBytes.length < ITSF_V2_HEADER_LENGTH) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This CHM file is truncated. Its header is incomplete.",
		);
	}

	const view = new DataView(
		fileBytes.buffer,
		fileBytes.byteOffset,
		fileBytes.byteLength,
	);
	const version = view.getUint32(4, true);
	const headerLength = view.getUint32(8, true);

	const directoryOffset = readU64(view, SECTION_TABLE + 0x10);
	const directoryLength = readU64(view, SECTION_TABLE + 0x18);

	const hasContentOffset =
		version >= 3 &&
		headerLength >= ITSF_V3_HEADER_LENGTH &&
		fileBytes.length >= ITSF_V3_HEADER_LENGTH;
	const contentOffset = hasContentOffset
		? readU64(view, ITSF_V2_HEADER_LENGTH)
		: null;

	return {
		version,
		headerLength,
		directoryOffset,
		directoryLength,
		contentOffset,
	};
}

/**
 * Reads the title out of the `#SYSTEM` file: a version dword followed by
 * records of (code word, length word, data). Code 3 is the title.
 */
function readSystemTitle(system: Uint8Array): string | undefined {
	const view = new DataView(
		system.buffer,
		system.byteOffset,
		system.byteLength,
	);
	let pos = 4;
	while (pos + 4 <= system.length) {
		const code = view.getUint16(pos, true);
		const length = view.getUint16(pos + 2, true);
		pos += 4;
		if (pos + length > system.length) break;
		if (code === 3) {
			const raw = system.subarray(pos, pos + length);
			const end = raw.indexOf(0);
			const text = new TextDecoder("windows-1252")
				.decode(end >= 0 ? raw.subarray(0, end) : raw)
				.trim();
			return text || undefined;
		}
		pos += length;
	}
	return undefined;
}

/**
 * Internal CHM bookkeeping (`#SYSTEM`, `$FIftiMain`, `::DataSpace/...`) is not
 * documentation. The table of contents and index are, even when they sit at
 * the root under an internal-looking name.
 */
function isUserFacing(path: string): boolean {
	if (!path || path.endsWith("/")) return false;
	const lower = path.toLowerCase();
	if (lower.endsWith(".hhc") || lower.endsWith(".hhk")) return true;
	return !(
		path.startsWith("#") ||
		path.startsWith("$") ||
		path.startsWith(":")
	);
}

/** Directory entries and the files readable from content section 0. */
export interface ChmDirectory {
	layout: ItsfLayout;
	title?: string;
	entries: ChmFileEntry[];
	/** User-facing files stored uncompressed, keyed by path. */
	storedFiles: Record<string, Uint8Array>;
	/** User-facing files stored in a compressed (LZX) section. */
	compressedFiles: string[];
}

/**
 * Parses the ITSF header and ITSP directory, and copies out every file kept
 * uncompressed in content section 0.
 */
export function readChmDirectory(fileBytes: Uint8Array): ChmDirectory {
	const layout = readItsfLayout(fileBytes);
	const { directoryOffset } = layout;

	if (directoryOffset + ITSP_HEADER_LENGTH > fileBytes.length) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This CHM file is damaged or truncated. Its directory lies past the end of the file.",
		);
	}
	if (ascii(fileBytes, directoryOffset, 4) !== "ITSP") {
		throw new InputError(
			"CORRUPT_INPUT",
			"This CHM file is damaged. Its directory header is missing where the file header says it should be.",
		);
	}

	const view = new DataView(
		fileBytes.buffer,
		fileBytes.byteOffset,
		fileBytes.byteLength,
	);
	const itspHeaderLength = view.getUint32(directoryOffset + 8, true);
	const chunkSize = view.getUint32(directoryOffset + 0x10, true);
	const firstPmgl = view.getInt32(directoryOffset + 0x20, true);
	const lastPmgl = view.getInt32(directoryOffset + 0x24, true);
	const numChunks = view.getUint32(directoryOffset + 0x2c, true);

	if (
		itspHeaderLength < ITSP_HEADER_LENGTH ||
		chunkSize < 0x20 ||
		chunkSize > MAX_CHUNK_SIZE
	) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This CHM file is damaged. Its directory header has impossible sizes.",
		);
	}

	const chunksStart = directoryOffset + itspHeaderLength;
	// Version 2 has no content offset in the header; section 0 follows the
	// last directory chunk (the same rule libmspack applies).
	const contentOffset =
		layout.contentOffset ?? chunksStart + chunkSize * numChunks;

	const entries: ChmFileEntry[] = [];
	const textDecoder = new TextDecoder("utf-8");
	const startChunk = Math.max(0, firstPmgl);
	const endChunk = Math.min(
		lastPmgl >= 0 ? lastPmgl : numChunks - 1,
		Math.max(0, numChunks - 1),
	);

	for (let c = startChunk; c <= endChunk; c++) {
		const chunkOffset = chunksStart + c * chunkSize;
		if (chunkOffset + 0x14 > fileBytes.length) break;
		if (ascii(fileBytes, chunkOffset, 4) !== "PMGL") continue;

		const freeSpace = view.getUint32(chunkOffset + 4, true);
		const chunk = fileBytes.subarray(chunkOffset, chunkOffset + chunkSize);
		const limit = Math.min(chunk.length, Math.max(0x14, chunkSize - freeSpace));
		const ptr = { pos: 0x14 };

		while (ptr.pos < limit) {
			const nameLength = readEncInt(chunk, ptr);
			if (nameLength <= 0 || ptr.pos + nameLength > chunk.length) break;
			const name = textDecoder.decode(
				chunk.subarray(ptr.pos, ptr.pos + nameLength),
			);
			ptr.pos += nameLength;
			const section = readEncInt(chunk, ptr);
			const offset = readEncInt(chunk, ptr);
			const length = readEncInt(chunk, ptr);
			entries.push({ name, section, offset, length });
		}
	}

	let title: string | undefined;
	const storedFiles: Record<string, Uint8Array> = {};
	const compressedFiles: string[] = [];

	for (const entry of entries) {
		const path = entry.name.replace(/^\//, "");
		if (!path || entry.length <= 0) continue;

		const start = contentOffset + entry.offset;
		const end = start + entry.length;
		const readable = entry.section === 0 && end <= fileBytes.length;

		if (path === "#SYSTEM" && readable) {
			title = readSystemTitle(fileBytes.subarray(start, end));
		}
		if (!isUserFacing(path)) continue;

		if (entry.section !== 0) {
			compressedFiles.push(path);
		} else if (readable) {
			storedFiles[path] = fileBytes.subarray(start, end);
		}
	}

	return { layout, title, entries, storedFiles, compressedFiles };
}

function buildManifest(
	version: number,
	title: string | undefined,
	fileList: string[],
	missing: number,
): string {
	return [
		"# Microsoft Compiled HTML Help (CHM) Extraction Manifest",
		"",
		`**Format:** Microsoft ITSF Compiled HTML Help (v${version})`,
		`**Document Title:** ${title || "Compiled Help Document"}`,
		`**Total Extracted Files:** ${fileList.length} files`,
		...(missing > 0
			? [`**Files Not Extracted:** ${missing} compressed files`]
			: []),
		"",
		"## Extracted Files & Pages",
		fileList.length > 0
			? fileList.map((f) => `- \`${f}\``).join("\n")
			: "*No HTML pages or media assets could be read.*",
		"",
		"## Usage Information",
		"- Open any `.html` or `.htm` page directly in your browser without needing Windows Help Viewer (`hh.exe`).",
		"- If present, `.hhc` contains the table of contents and `.hhk` contains the index keywords.",
		"",
		"---",
		"Decompiled 100% locally in-browser via convrtr (Zero-Server Guarantee).",
	].join("\n");
}

/**
 * Parses a Microsoft Compiled HTML Help (.chm / ITSF) file and packs every
 * file stored uncompressed (content section 0) into a ZIP archive.
 *
 * Synchronous and dependency-free. Files in the compressed (LZX) section are
 * counted but not decoded here; `convertChmToZip` hands those to 7-Zip.
 */
export function parseChm(fileBytes: Uint8Array): ChmMetadata {
	const dir = readChmDirectory(fileBytes);
	const fileList = Object.keys(dir.storedFiles);
	const output: Record<string, Uint8Array> = { ...dir.storedFiles };
	output["CHM_MANIFEST.md"] = new TextEncoder().encode(
		buildManifest(
			dir.layout.version,
			dir.title,
			fileList,
			dir.compressedFiles.length,
		),
	);
	return {
		version: dir.layout.version,
		title: dir.title,
		extractedFilesCount: fileList.length,
		fileList,
		zipBytes: zipSync(output, { level: 6 }),
	};
}

/**
 * Decompresses the whole CHM with 7-Zip, whose CHM handler implements LZX.
 * Returns null when 7-Zip cannot open or unpack it.
 */
async function extractWithSevenZip(
	fileBytes: Uint8Array,
): Promise<Record<string, Uint8Array> | null> {
	try {
		const { unpackSevenZip, listUnpackedFiles, readUnpackedFile } =
			await import("../cb7/parser");
		const { seven, outDir, cleanup } = await unpackSevenZip(
			fileBytes,
			MAX_SEVEN_ZIP_BYTES,
			"CHM",
		);
		try {
			const files: Record<string, Uint8Array> = {};
			for (const path of listUnpackedFiles(seven, outDir)) {
				const relative = path.slice(outDir.length + 1);
				if (!isUserFacing(relative)) continue;
				const data = readUnpackedFile(seven, path);
				if (data.length > 0) files[relative] = data.slice();
			}
			return files;
		} finally {
			cleanup();
		}
	} catch {
		return null;
	}
}

/**
 * Main conversion entry point for CHM to ZIP decompiler.
 *
 * Nearly every CHM compiled by Microsoft's HTML Help Workshop keeps its pages
 * LZX-compressed in content section 1; only bookkeeping lives uncompressed in
 * section 0. The native parser validates the file and reads section 0, and
 * 7-Zip is loaded only when compressed pages are actually present.
 */
export async function convertChmToZip(
	input: ArrayBuffer,
	onProgress?: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): Promise<ArrayBuffer> {
	onProgress?.(0.1, "Reading CHM ITSF header & directory chunks...");
	const bytes = new Uint8Array(input);
	const dir = readChmDirectory(bytes);

	if (
		Object.keys(dir.storedFiles).length === 0 &&
		dir.compressedFiles.length === 0
	) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This CHM file's directory lists no pages, images or other documentation files.",
		);
	}

	let files: Record<string, Uint8Array> = { ...dir.storedFiles };
	let missing = 0;

	if (dir.compressedFiles.length > 0) {
		onProgress?.(0.3, "Decompressing LZX-compressed pages...");
		const unpacked = await extractWithSevenZip(bytes);
		if (unpacked && Object.keys(unpacked).length > 0) {
			files = { ...files, ...unpacked };
		}
		missing = dir.compressedFiles.filter((path) => !files[path]).length;
	}

	const fileList = Object.keys(files);
	if (fileList.length === 0) {
		throw new Error(
			`Could not decompress any of the ${dir.compressedFiles.length} compressed files in this CHM file.`,
		);
	}
	if (missing > 0) {
		onNotice?.(
			`Could not decompress ${missing} of ${dir.compressedFiles.length} compressed files in this CHM file. The ZIP holds every other file.`,
		);
	}

	onProgress?.(
		0.6,
		`Decompiled ${fileList.length} HTML topics and media assets...`,
	);
	onProgress?.(0.9, "Compressing extracted files into ZIP archive...");
	const output: Record<string, Uint8Array> = { ...files };
	output["CHM_MANIFEST.md"] = new TextEncoder().encode(
		buildManifest(dir.layout.version, dir.title, fileList, missing),
	);
	const zipBytes = zipSync(output, { level: 6 });

	onProgress?.(1.0, "Complete");
	return zipBytes.buffer.slice(
		zipBytes.byteOffset,
		zipBytes.byteOffset + zipBytes.byteLength,
	) as ArrayBuffer;
}
