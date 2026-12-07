import { zipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { goodnotesToPdfEngine } from "../index";
import { sniffAttachment } from "../parser";

/** A valid 1x1 RGBA PNG. */
const PNG_1X1 = Uint8Array.from(
	atob(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	),
	(c) => c.charCodeAt(0),
);

/**
 * The parts of a baseline JPEG that pdf-lib reads (SOI, an SOF0 frame header
 * for a 4x3 RGB image, EOI). pdf-lib embeds JPEG bytes as-is, so no scan
 * data is needed for it to place the image.
 */
const JPEG_4X3 = new Uint8Array([
	0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x03, 0x00, 0x04, 0x03, 0x01,
	0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]);

/** An HEIC file header: an ISO-BMFF `ftyp` box with the `heic` brand. */
const HEIC_HEADER = new Uint8Array([
	0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x00,
	0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
]);

async function pdfWithPages(...sizes: Array<[number, number]>) {
	const doc = await PDFDocument.create();
	for (const size of sizes) doc.addPage(size);
	return doc.save();
}

/** Protobuf-ish stroke data, as GoodNotes keeps under `notes/`. */
function strokeData(): Uint8Array {
	return new Uint8Array(512).map((_, i) => (i * 37 + 11) % 256);
}

function run(zip: Uint8Array) {
	const notices: string[] = [];
	const result = goodnotesToPdfEngine.run(
		zip.buffer.slice(
			zip.byteOffset,
			zip.byteOffset + zip.byteLength,
		) as ArrayBuffer,
		{},
		() => {},
		(m) => notices.push(m),
	);
	return { result, notices };
}

describe("goodnotesToPdfEngine", () => {
	it("probes successfully in all environments", async () => {
		expect(await goodnotesToPdfEngine.probe()).toBe(true);
	});

	it("identifies attachments by magic bytes, not by name", async () => {
		expect(sniffAttachment(await pdfWithPages([10, 10]))).toBe("pdf");
		expect(sniffAttachment(PNG_1X1)).toBe("png");
		expect(sniffAttachment(JPEG_4X3)).toBe("jpeg");
		expect(sniffAttachment(HEIC_HEADER)).toBe("heic");
		expect(sniffAttachment(strokeData())).toBeNull();
	});

	it("extracts a single PDF file directly from .goodnotes zip", async () => {
		const zipData = zipSync({
			"document.pdf": await pdfWithPages([200, 200]),
			"metadata.json": new TextEncoder().encode('{"version": 1}'),
		});

		const result = await goodnotesToPdfEngine.run(zipData.buffer, {}, () => {});
		const parsed = await PDFDocument.load(result);
		expect(parsed.getPageCount()).toBe(1);
	});

	it("merges multiple ordered PDF page fragments into one document", async () => {
		const zipData = zipSync({
			"pages/page-0.pdf": await pdfWithPages([100, 100]),
			"pages/page-1.pdf": await pdfWithPages([200, 200]),
		});

		const result = await goodnotesToPdfEngine.run(zipData.buffer, {}, () => {});
		const parsed = await PDFDocument.load(result);
		expect(parsed.getPageCount()).toBe(2);
	});

	it("renders a real GoodNotes layout: UUID-named attachments with no extension", async () => {
		// The production failure: GoodNotes 5/6 names attachments by UUID with
		// no extension, so a suffix match found nothing and every notebook
		// failed with "No renderable PDF pages or page images".
		const zip = zipSync({
			"index.attachments.pb": new Uint8Array([0x0a, 0x24, 0x31]),
			"index.notes.pb": new Uint8Array([0x0a, 0x24, 0x32]),
			"schema.pb": new Uint8Array([0x08, 0x01]),
			"notes/6B1F1C9E-3D0A-4F4B-9B1C-7E2A8D1F0C11": strokeData(),
			"attachments/0E8D7B4A-5F21-4C3E-A8B9-2D6F1E0A9C77": await pdfWithPages(
				[612, 792],
				[612, 792],
			),
			"attachments/F3C2A1B0-9E8D-4C7B-A6F5-E4D3C2B1A099": PNG_1X1,
			"thumbnail.jpg": JPEG_4X3,
		});

		const { result, notices } = run(zip);
		const parsed = await PDFDocument.load(await result);
		// Two imported PDF pages, then the picture. The thumbnail is not a page.
		expect(parsed.getPageCount()).toBe(3);
		expect(notices).toEqual([
			"Handwriting, typed text and shapes drawn in GoodNotes are not included. This PDF holds the notebook's imported PDF pages and images.",
		]);
	});

	it("returns a lone imported PDF byte for byte", async () => {
		const pdf = await pdfWithPages([300, 400], [300, 400], [300, 400]);
		const zip = zipSync({
			"notes/AAAA": strokeData(),
			"attachments/1F2E3D4C-0000-4000-8000-000000000001": pdf,
		});
		const { result, notices } = run(zip);
		expect(new Uint8Array(await result)).toEqual(pdf);
		expect(notices).toHaveLength(1);
	});

	it("falls back to the preview thumbnail for a handwriting-only notebook", async () => {
		const zip = zipSync({
			"index.notes.pb": new Uint8Array([0x0a, 0x01]),
			"notes/6B1F1C9E-3D0A-4F4B-9B1C-7E2A8D1F0C11": strokeData(),
			"thumbnail.jpg": JPEG_4X3,
		});
		const { result, notices } = run(zip);
		const parsed = await PDFDocument.load(await result);
		expect(parsed.getPageCount()).toBe(1);
		expect(parsed.getPage(0).getSize()).toEqual({ width: 4, height: 3 });
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatch(
			/^This notebook holds only handwriting, which this tool cannot render\./,
		);
	});

	it("reports pictures it cannot decode instead of failing", async () => {
		// No HEIC decoder exists in this test environment, as in Chrome/Edge.
		const zip = zipSync({
			"notes/AAAA": strokeData(),
			"attachments/11111111-1111-4111-8111-111111111111": await pdfWithPages([
				100, 100,
			]),
			"attachments/22222222-2222-4222-8222-222222222222": HEIC_HEADER,
		});
		const { result, notices } = run(zip);
		const parsed = await PDFDocument.load(await result);
		expect(parsed.getPageCount()).toBe(1);
		expect(notices).toContain(
			"1 attachment could not be added: encrypted or damaged PDFs, or pictures in a format this browser cannot decode.",
		);
	});

	it("never inflates stroke data", async () => {
		// The notes member's deflate stream is broken. Inflating it would
		// throw; the notebook must convert anyway.
		const zip = zipSync({
			"notes/AAAA": new Uint8Array(4096).map((_, i) => (i * 31) % 251),
			"thumbnail.jpg": JPEG_4X3,
		});
		const nameLen = new DataView(zip.buffer).getUint16(26, true);
		zip.fill(0xff, 30 + nameLen, 30 + nameLen + 64);
		const { result } = run(zip);
		const parsed = await PDFDocument.load(await result);
		expect(parsed.getPageCount()).toBe(1);
	});

	it("classifies non-zip files as unsupported and broken zips as corrupt", async () => {
		const badBytes = new TextEncoder().encode("NOT_A_VALID_ZIP_FILE");
		await expect(
			goodnotesToPdfEngine.run(badBytes.buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });

		const truncated = zipSync({ "a.pdf": await pdfWithPages([1, 1]) }).slice(
			0,
			40,
		);
		await expect(
			goodnotesToPdfEngine.run(truncated.buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });
	});

	it("rejects a handwriting-only notebook with no preview as unsupported", async () => {
		const zip = zipSync({
			"index.notes.pb": new Uint8Array([0x0a, 0x01]),
			"notes/6B1F1C9E-3D0A-4F4B-9B1C-7E2A8D1F0C11": strokeData(),
		});
		await expect(run(zip).result).rejects.toMatchObject({
			name: "InputError",
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/holds only handwriting/),
		});

		const emptyZip = zipSync({
			"metadata.json": new TextEncoder().encode("{}"),
		});
		await expect(run(emptyZip).result).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
		});
	});
});
