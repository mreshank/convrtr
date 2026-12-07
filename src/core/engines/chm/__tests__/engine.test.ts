import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { chmToZipEngine } from "../index";
import {
	parseChm,
	readChmDirectory,
	readEncInt,
	readItsfLayout,
} from "../parser";

function writeEncInt(val: number): number[] {
	const bytes = [val & 0x7f];
	let temp = Math.floor(val / 128);
	while (temp > 0) {
		bytes.unshift(0x80 | (temp & 0x7f));
		temp = Math.floor(temp / 128);
	}
	return bytes;
}

function writeGuid(view: DataView, at: number, guid: string): void {
	const hex = guid.replace(/[{}-]/g, "");
	view.setUint32(at, Number.parseInt(hex.slice(0, 8), 16), true);
	view.setUint16(at + 4, Number.parseInt(hex.slice(8, 12), 16), true);
	view.setUint16(at + 6, Number.parseInt(hex.slice(12, 16), 16), true);
	for (let i = 0; i < 8; i++) {
		view.setUint8(
			at + 8 + i,
			Number.parseInt(hex.slice(16 + i * 2, 18 + i * 2), 16),
		);
	}
}

type FixtureFile = { name: string; data: Uint8Array; section?: number };

/**
 * Builds a CHM laid out the way hhc.exe writes one, per the ITSF spec used
 * by libmspack and 7-Zip:
 *
 *   ITSF header (0x38) + header section table (4 qwords at 0x38)
 *   [v3 only] content section 0 offset (qword at 0x58)
 *   header section 0 (0x18 bytes, starts FE 01 00 00)
 *   header section 1: ITSP header (0x54) + one PMGL chunk
 *   content section 0
 *
 * Header section 0 sits between the header and the directory on purpose: a
 * parser that reads the directory offset from the section 0 slot (0x38)
 * instead of the section 1 slot (0x48) lands on FE 01 and fails, which is
 * exactly the production failure.
 */
function buildChm(version: 2 | 3, files: FixtureFile[]): Uint8Array {
	const headerLength = version === 3 ? 0x60 : 0x58;
	const hs0Offset = headerLength;
	const hs0Length = 0x18;
	const hs1Offset = hs0Offset + hs0Length;
	const itspLength = 0x54;
	const chunkSize = 0x200;
	const hs1Length = itspLength + chunkSize;
	const contentOffset = hs1Offset + hs1Length;

	// Directory entries, with section 0 offsets relative to content offset.
	const entryBytes: number[] = [];
	const content: number[] = [];
	for (const file of files) {
		const section = file.section ?? 0;
		const name = new TextEncoder().encode(`/${file.name}`);
		entryBytes.push(...writeEncInt(name.length), ...name);
		entryBytes.push(...writeEncInt(section));
		entryBytes.push(...writeEncInt(section === 0 ? content.length : 0));
		entryBytes.push(...writeEncInt(file.data.length));
		if (section === 0) content.push(...file.data);
	}

	const total = contentOffset + content.length;
	const out = new Uint8Array(total);
	const view = new DataView(out.buffer);

	out.set(new TextEncoder().encode("ITSF"), 0);
	view.setUint32(4, version, true);
	view.setUint32(8, headerLength, true);
	view.setUint32(0x0c, 1, true);
	view.setUint32(0x14, 0x0409, true);
	writeGuid(view, 0x18, "{7C01FD10-7BAA-11D0-9E0C-00A0C922E6EC}");
	writeGuid(view, 0x28, "{7C01FD11-7BAA-11D0-9E0C-00A0C922E6EC}");
	view.setUint32(0x38, hs0Offset, true);
	view.setUint32(0x40, hs0Length, true);
	view.setUint32(0x48, hs1Offset, true);
	view.setUint32(0x50, hs1Length, true);
	if (version === 3) view.setUint32(0x58, contentOffset, true);

	view.setUint32(hs0Offset, 0x01fe, true);
	view.setUint32(hs0Offset + 8, total, true);

	const itsp = hs1Offset;
	out.set(new TextEncoder().encode("ITSP"), itsp);
	view.setUint32(itsp + 4, 1, true);
	view.setUint32(itsp + 8, itspLength, true);
	view.setUint32(itsp + 0x0c, 0x0a, true);
	view.setUint32(itsp + 0x10, chunkSize, true);
	view.setUint32(itsp + 0x14, 2, true);
	view.setUint32(itsp + 0x18, 1, true);
	view.setInt32(itsp + 0x1c, -1, true);
	view.setInt32(itsp + 0x20, 0, true);
	view.setInt32(itsp + 0x24, 0, true);
	view.setInt32(itsp + 0x28, -1, true);
	view.setUint32(itsp + 0x2c, 1, true);
	view.setUint32(itsp + 0x30, 0x0409, true);
	writeGuid(view, itsp + 0x34, "{5D02926A-212E-11D0-9DF9-00A0C922E6EC}");
	view.setUint32(itsp + 0x44, itspLength, true);
	view.setInt32(itsp + 0x48, -1, true);
	view.setInt32(itsp + 0x4c, -1, true);
	view.setInt32(itsp + 0x50, -1, true);

	const pmgl = itsp + itspLength;
	out.set(new TextEncoder().encode("PMGL"), pmgl);
	view.setUint32(pmgl + 4, chunkSize - 0x14 - entryBytes.length, true);
	view.setInt32(pmgl + 0x0c, -1, true);
	view.setInt32(pmgl + 0x10, -1, true);
	out.set(entryBytes, pmgl + 0x14);

	out.set(content, contentOffset);
	return out;
}

function systemFile(title: string): Uint8Array {
	const text = new TextEncoder().encode(`${title}\0`);
	const out = new Uint8Array(4 + 4 + text.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, 3, true);
	view.setUint16(4, 3, true); // code 3: title
	view.setUint16(6, text.length, true);
	out.set(text, 8);
	return out;
}

const html = new TextEncoder().encode(
	"<html><body><h1>User Manual</h1></body></html>",
);
const css = new TextEncoder().encode("body { color: black; }");

function fixtureFiles(): FixtureFile[] {
	return [
		{ name: "#SYSTEM", data: systemFile("Widget Reference") },
		{ name: "index.html", data: html },
		{ name: "css/style.css", data: css },
		{ name: "toc.hhc", data: new TextEncoder().encode("<ul></ul>") },
	];
}

function asBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer;
}

describe("Microsoft Compiled HTML Help (CHM) Parser & Engine", () => {
	it("reads ENCINT variable length encoded numbers accurately", () => {
		expect(readEncInt(new Uint8Array([0]), { pos: 0 })).toBe(0);
		expect(readEncInt(new Uint8Array([42]), { pos: 0 })).toBe(42);
		expect(readEncInt(new Uint8Array([127]), { pos: 0 })).toBe(127);
		// 128 in ENCINT: 0x81, 0x00 -> (1 << 7) | 0 = 128
		expect(readEncInt(new Uint8Array([0x81, 0x00]), { pos: 0 })).toBe(128);
		// Past 2^31 must not wrap negative.
		const big = 2 ** 33 + 5;
		expect(readEncInt(new Uint8Array(writeEncInt(big)), { pos: 0 })).toBe(big);
	});

	it("reads the directory offset from header section 1, not section 0", () => {
		const v3 = readItsfLayout(buildChm(3, fixtureFiles()));
		expect(v3.version).toBe(3);
		expect(v3.directoryOffset).toBe(0x60 + 0x18);
		expect(v3.contentOffset).toBe(0x78 + 0x54 + 0x200);

		const v2 = readItsfLayout(buildChm(2, fixtureFiles()));
		expect(v2.version).toBe(2);
		expect(v2.directoryOffset).toBe(0x58 + 0x18);
		// Version 2 has no content offset field; it is derived later.
		expect(v2.contentOffset).toBeNull();
	});

	it.each([3, 2] as const)(
		"extracts stored pages from an ITSF version %i file",
		(version) => {
			const result = parseChm(buildChm(version, fixtureFiles()));
			expect(result.version).toBe(version);
			expect(result.title).toBe("Widget Reference");
			expect(result.fileList.sort()).toEqual([
				"css/style.css",
				"index.html",
				"toc.hhc",
			]);

			const unzipped = unzipSync(result.zipBytes);
			expect(new TextDecoder().decode(unzipped["index.html"])).toContain(
				"User Manual",
			);
			expect(new TextDecoder().decode(unzipped["css/style.css"])).toContain(
				"color: black;",
			);
			expect(unzipped["#SYSTEM"]).toBeUndefined();
			expect(new TextDecoder().decode(unzipped["CHM_MANIFEST.md"])).toContain(
				"Widget Reference",
			);
		},
	);

	it("lists compressed-section files separately from stored ones", () => {
		const dir = readChmDirectory(
			buildChm(3, [
				...fixtureFiles(),
				{ name: "chapter1.htm", data: new Uint8Array(40), section: 1 },
			]),
		);
		expect(dir.compressedFiles).toEqual(["chapter1.htm"]);
		expect(Object.keys(dir.storedFiles)).toContain("index.html");
	});

	it("classifies a non-CHM file as unsupported input", () => {
		const badBytes = new Uint8Array(120);
		expect(() => parseChm(badBytes)).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED_INPUT" }),
		);
		expect(() => parseChm(badBytes)).toThrow(/not a Microsoft Compiled HTML/);
	});

	it("classifies a missing directory as corrupt input", () => {
		const bytes = buildChm(3, fixtureFiles());
		bytes.set([0, 0, 0, 0], 0x78); // wipe the ITSP signature
		expect(() => parseChm(bytes)).toThrow(
			expect.objectContaining({ code: "CORRUPT_INPUT" }),
		);

		const truncated = buildChm(3, fixtureFiles()).subarray(0, 0x70);
		expect(() => parseChm(truncated)).toThrow(
			expect.objectContaining({ code: "CORRUPT_INPUT" }),
		);
	});

	it("runs conversion through chmToZipEngine", async () => {
		expect(await chmToZipEngine.probe()).toBe(true);

		let progress = 0;
		const notices: string[] = [];
		const outputBuffer = await chmToZipEngine.run(
			asBuffer(buildChm(3, fixtureFiles())),
			{},
			(p) => {
				progress = p;
			},
			(message) => notices.push(message),
		);

		expect(progress).toBe(1.0);
		expect(notices).toEqual([]);
		const unzipped = unzipSync(new Uint8Array(outputBuffer));
		expect(unzipped["index.html"]).toBeDefined();
		expect(unzipped["CHM_MANIFEST.md"]).toBeDefined();
	});

	it("hands compressed pages to 7-Zip and reports any it cannot decode", async () => {
		// The section 1 entry points at an LZX stream that does not exist, so
		// 7-Zip opens the file but cannot decode that page. The stored pages
		// must still come through, and the gap must be reported, not hidden.
		const notices: string[] = [];
		const out = await chmToZipEngine.run(
			asBuffer(
				buildChm(3, [
					...fixtureFiles(),
					{ name: "chapter1.htm", data: new Uint8Array(40), section: 1 },
				]),
			),
			{},
			() => {},
			(message) => notices.push(message),
		);
		const unzipped = unzipSync(new Uint8Array(out));
		expect(unzipped["index.html"]).toBeDefined();
		expect(unzipped["chapter1.htm"]).toBeUndefined();
		expect(notices).toEqual([
			"Could not decompress 1 of 1 compressed files in this CHM file. The ZIP holds every other file.",
		]);
	}, 120000);

	it("rejects a CHM whose directory lists nothing as corrupt", async () => {
		await expect(
			chmToZipEngine.run(asBuffer(buildChm(3, [])), {}, () => {}),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });
	});
});
