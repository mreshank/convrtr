import { unzipSync } from "fflate";
import type { PDFDocument, PDFImage } from "pdf-lib";
import { InputError } from "@/core/pipeline/input-error";

/**
 * What a member of the archive turned out to be, judged by its bytes.
 *
 * GoodNotes 5 and 6 store imported PDFs and pictures under `attachments/`,
 * named by UUID with no file extension, so the name says nothing. The
 * previous parser matched `.pdf`/`.png`/`.jpg` suffixes, found none in real
 * notebooks, and failed every one that was not a hand-built test fixture.
 */
type Kind = "pdf" | "png" | "jpeg" | "heic" | "avif" | "webp" | "gif";

const MIME: Record<Exclude<Kind, "pdf">, string> = {
	png: "image/png",
	jpeg: "image/jpeg",
	heic: "image/heic",
	avif: "image/avif",
	webp: "image/webp",
	gif: "image/gif",
};

const HEIF_BRANDS = new Set([
	"heic",
	"heix",
	"hevc",
	"hevx",
	"heim",
	"heis",
	"hevm",
	"hevs",
	"mif1",
	"msf1",
]);

/** Pictures larger than an A4 page are scaled down onto one. */
const MAX_PAGE_SIDE = 842;

function ascii(bytes: Uint8Array, start: number, end: number): string {
	return String.fromCharCode(...bytes.subarray(start, end));
}

/** Identifies a member by its magic bytes, or null when it is not renderable. */
export function sniffAttachment(bytes: Uint8Array): Kind | null {
	if (bytes.length < 12) return null;
	if (
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "png";
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "jpeg";
	}
	if (ascii(bytes, 4, 8) === "ftyp") {
		const brand = ascii(bytes, 8, 12);
		if (HEIF_BRANDS.has(brand)) return "heic";
		if (brand === "avif" || brand === "avis") return "avif";
		return null; // MP4/MOV audio or video recordings
	}
	if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
		return "webp";
	}
	if (ascii(bytes, 0, 4) === "GIF8") return "gif";
	// The PDF header may legally follow up to 1 KiB of leading junk.
	if (ascii(bytes, 0, Math.min(bytes.length, 1024)).includes("%PDF-")) {
		return "pdf";
	}
	return null;
}

/**
 * Notebook structure, not content: page stroke data (`notes/`), the search
 * index (`search/`) and protobuf indexes (`index.*.pb`, `schema.pb`). None of
 * it is renderable, and stroke data can be most of the archive, so it is
 * never inflated.
 */
function isNotebookData(name: string): boolean {
	return (
		name.startsWith("notes/") ||
		name.startsWith("search/") ||
		name.endsWith(".pb")
	);
}

function isThumbnail(name: string): boolean {
	return /thumb/i.test(name);
}

const naturalSort = (a: string, b: string) =>
	a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/**
 * pdf-lib's image embedders read through `new DataView(bytes.buffer)` and
 * ignore `byteOffset`, so a view into a larger buffer must be copied first.
 */
function tight(bytes: Uint8Array): Uint8Array {
	return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
		? bytes
		: bytes.slice();
}

function copyOut(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

/**
 * Re-encodes a picture pdf-lib cannot embed (HEIC, AVIF, WebP, GIF) through
 * the browser's own decoders. Returns null where the browser has no decoder,
 * as Chrome and Edge have none for HEIC.
 */
async function rasterizeToJpeg(
	bytes: Uint8Array,
	mime: string,
): Promise<Uint8Array | null> {
	if (
		typeof createImageBitmap !== "function" ||
		typeof OffscreenCanvas === "undefined"
	) {
		return null;
	}
	try {
		const bitmap = await createImageBitmap(
			new Blob([bytes.slice()], { type: mime }),
		);
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		// Paper behind transparent pixels: JPEG has no alpha. A pixel value, not
		// a UI colour, so it is named rather than taken from the design tokens.
		ctx.fillStyle = "white";
		ctx.fillRect(0, 0, bitmap.width, bitmap.height);
		ctx.drawImage(bitmap, 0, 0);
		bitmap.close();
		const blob = await canvas.convertToBlob({
			type: "image/jpeg",
			quality: 0.92,
		});
		return new Uint8Array(await blob.arrayBuffer());
	} catch {
		return null;
	}
}

/** Places one picture on its own page. Returns false when it cannot be decoded. */
async function addImagePage(
	doc: PDFDocument,
	bytes: Uint8Array,
	kind: Exclude<Kind, "pdf">,
): Promise<boolean> {
	try {
		let image: PDFImage;
		if (kind === "png") {
			image = await doc.embedPng(tight(bytes));
		} else if (kind === "jpeg") {
			image = await doc.embedJpg(tight(bytes));
		} else {
			const jpeg = await rasterizeToJpeg(bytes, MIME[kind]);
			if (!jpeg) return false;
			image = await doc.embedJpg(jpeg);
		}
		const scale = Math.min(
			1,
			MAX_PAGE_SIDE / Math.max(image.width, image.height),
		);
		const width = image.width * scale;
		const height = image.height * scale;
		const page = doc.addPage([width, height]);
		page.drawImage(image, { x: 0, y: 0, width, height });
		return true;
	} catch {
		return false;
	}
}

interface Member {
	name: string;
	bytes: Uint8Array;
	kind: Kind;
}

function plural(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

/**
 * Builds a PDF from a GoodNotes (.goodnotes) notebook.
 *
 * A .goodnotes file is a ZIP. Handwriting, typed text and shapes are
 * GoodNotes-specific protobuf stroke data under `notes/`, which this tool does
 * not render. What it can render is everything the notebook carries as an
 * ordinary file: imported PDFs (merged page for page) and inserted pictures
 * (one page each), all identified by magic bytes. A notebook with nothing but
 * handwriting falls back to its preview thumbnail, with a notice saying so.
 */
export async function extractGoodnotesToPdf(
	input: ArrayBuffer,
	onProgress?: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): Promise<ArrayBuffer> {
	onProgress?.(0.1, "READ");
	const bytes = new Uint8Array(input);

	// List first, then inflate only members that could be renderable.
	const names: string[] = [];
	let unzipped: Record<string, Uint8Array>;
	try {
		unzipped = unzipSync(bytes, {
			filter: (file) => {
				if (file.name.endsWith("/")) return false;
				names.push(file.name);
				return (
					!isNotebookData(file.name) &&
					!file.name.includes("__MACOSX") &&
					file.originalSize > 0 &&
					(file.compression === 0 || file.compression === 8)
				);
			},
		});
	} catch {
		throw bytes[0] === 0x50 && bytes[1] === 0x4b
			? new InputError(
					"CORRUPT_INPUT",
					"This GoodNotes notebook is damaged or incomplete. Its archive could not be unpacked.",
				)
			: new InputError(
					"UNSUPPORTED_INPUT",
					"This file is not a GoodNotes notebook. A .goodnotes file is a ZIP archive, and this one is not.",
				);
	}

	onProgress?.(0.3, "EXTRACT");

	const isNotebook = names.some(isNotebookData);
	const documents: Member[] = [];
	const pictures: Member[] = [];
	const thumbnails: Member[] = [];
	for (const name of Object.keys(unzipped).sort(naturalSort)) {
		const data = unzipped[name];
		if (!data) continue;
		const kind = sniffAttachment(data);
		if (!kind) continue;
		const member = { name, bytes: data, kind };
		if (isThumbnail(name)) {
			if (kind !== "pdf") thumbnails.push(member);
		} else if (/icon/i.test(name)) {
			// App icons and UI sprites are not notebook content.
		} else if (kind === "pdf") {
			documents.push(member);
		} else {
			pictures.push(member);
		}
	}

	const handwritingNotice =
		"Handwriting, typed text and shapes drawn in GoodNotes are not included. This PDF holds the notebook's imported PDF pages and images.";

	// The common case: one imported PDF (an annotated textbook or slides).
	// Returned byte for byte, which also keeps any encryption or forms intact.
	const onlyDocument = documents[0];
	if (documents.length === 1 && pictures.length === 0 && onlyDocument) {
		if (isNotebook) onNotice?.(handwritingNotice);
		onProgress?.(1.0, "COMPLETE");
		return copyOut(onlyDocument.bytes);
	}

	const { PDFDocument } = await import("pdf-lib");

	if (documents.length > 0 || pictures.length > 0) {
		const merged = await PDFDocument.create();
		const total = documents.length + pictures.length;
		let skipped = 0;
		let done = 0;

		for (const member of documents) {
			try {
				const doc = await PDFDocument.load(tight(member.bytes));
				const pages = await merged.copyPages(doc, doc.getPageIndices());
				for (const page of pages) merged.addPage(page);
			} catch {
				// Encrypted or damaged attachments cannot be merged page by page.
				skipped++;
			}
			onProgress?.(0.3 + (++done / total) * 0.5, "ASSEMBLE");
		}
		for (const member of pictures) {
			const kind = member.kind as Exclude<Kind, "pdf">;
			if (!(await addImagePage(merged, member.bytes, kind))) skipped++;
			onProgress?.(0.3 + (++done / total) * 0.5, "ASSEMBLE");
		}

		if (merged.getPageCount() > 0) {
			if (isNotebook) onNotice?.(handwritingNotice);
			if (skipped > 0) {
				onNotice?.(
					`${plural(skipped, "attachment", "attachments")} could not be added: encrypted or damaged PDFs, or pictures in a format this browser cannot decode.`,
				);
			}
			onProgress?.(0.9, "ENCODE");
			const pdfBytes = await merged.save();
			onProgress?.(1.0, "COMPLETE");
			return copyOut(pdfBytes);
		}

		// Nothing merged, typically because every PDF is encrypted. The
		// largest one is almost certainly the imported document; hand it over
		// whole rather than failing.
		const largest = [...documents].sort(
			(a, b) => b.bytes.length - a.bytes.length,
		)[0];
		if (largest) {
			onNotice?.(
				`Only the largest of the notebook's ${plural(documents.length, "PDF", "PDFs")} could be included, because the others could not be merged.${isNotebook ? " Handwriting drawn in GoodNotes is not included." : ""}`,
			);
			onProgress?.(1.0, "COMPLETE");
			return copyOut(largest.bytes);
		}
	}

	// Handwriting only: the preview thumbnail is the one rendering of the
	// notebook in the archive. Better than nothing, if labelled honestly.
	if (thumbnails.length > 0) {
		const preview = await PDFDocument.create();
		for (const member of thumbnails) {
			await addImagePage(
				preview,
				member.bytes,
				member.kind as Exclude<Kind, "pdf">,
			);
		}
		if (preview.getPageCount() > 0) {
			onNotice?.(
				`This notebook holds only handwriting, which this tool cannot render. The PDF shows the notebook's ${plural(preview.getPageCount(), "preview thumbnail", "preview thumbnails")} instead of its full pages. To get every page, export the notebook as a PDF from the GoodNotes app.`,
			);
			onProgress?.(0.9, "ENCODE");
			const pdfBytes = await preview.save();
			onProgress?.(1.0, "COMPLETE");
			return copyOut(pdfBytes);
		}
	}

	throw new InputError(
		"UNSUPPORTED_INPUT",
		isNotebook
			? "This GoodNotes notebook holds only handwriting, with no imported PDFs, pictures or preview image, so there is nothing this tool can render. Export the notebook as a PDF from the GoodNotes app instead."
			: "This archive is not a GoodNotes notebook and contains no PDF pages or pictures to convert.",
	);
}
