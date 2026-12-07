import type { SqlJsStatic } from "sql.js";
import { describe, expect, it } from "vitest";
import { clipToPngEngine } from "../index";

async function sqlJs(): Promise<SqlJsStatic> {
	const mod = (await import("sql.js")) as unknown as {
		default: () => Promise<SqlJsStatic>;
	};
	return mod.default();
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IEND = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

/**
 * A PNG-shaped blob. Larger than an SQLite page, so the database stores it
 * across overflow pages: only a real SQLite reader gets the bytes back in
 * one piece.
 */
function fakePng(length: number, seed: number): Uint8Array {
	const png = new Uint8Array(length);
	png.set(PNG_SIGNATURE, 0);
	let state = seed;
	for (let i = PNG_SIGNATURE.length; i < length - IEND.length; i++) {
		state = (state * 1103515245 + 12345) >>> 0;
		png[i] = state >>> 24;
	}
	png.set(IEND, length - IEND.length);
	return png;
}

/** The CanvasPreview table as Clip Studio Paint creates it. */
async function buildDatabase(previews: Uint8Array[]): Promise<Uint8Array> {
	const SQL = await sqlJs();
	const db = new SQL.Database();
	db.run(
		"CREATE TABLE CanvasPreview (_PW_ID INTEGER PRIMARY KEY AUTOINCREMENT, CanvasId INTEGER, ImageData BLOB, ImageType INTEGER, ImageWidth INTEGER, ImageHeight INTEGER)",
	);
	db.run("CREATE TABLE Canvas (_PW_ID INTEGER PRIMARY KEY, CanvasWidth REAL)");
	for (const preview of previews) {
		const stmt = db.prepare(
			"INSERT INTO CanvasPreview (CanvasId, ImageData, ImageType, ImageWidth, ImageHeight) VALUES (1, ?, 1, 2048, 2048)",
		);
		stmt.bind([preview]);
		stmt.step();
		stmt.free();
	}
	const bytes = db.export();
	db.close();
	return bytes;
}

function chunk(tag: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(16 + data.length);
	out.set(new TextEncoder().encode(tag), 0);
	new DataView(out.buffer).setBigUint64(8, BigInt(data.length), false);
	out.set(data, 16);
	return out;
}

/**
 * A .clip container: CSFCHUNK header, then Head, Exta, SQLi and Foot chunks
 * with big-endian u64 sizes. The Exta chunk carries a decoy PNG, so a
 * byte-scanner that picked "the largest PNG anywhere" would get it wrong.
 */
function buildClip(
	database: Uint8Array,
	decoy: Uint8Array,
): Uint8Array<ArrayBuffer> {
	const extaId = new TextEncoder().encode("extrnlid0123456789ABCDEF");
	const exta = new Uint8Array(8 + extaId.length + 8 + decoy.length);
	const extaView = new DataView(exta.buffer);
	extaView.setBigUint64(0, BigInt(extaId.length), false);
	exta.set(extaId, 8);
	extaView.setBigUint64(8 + extaId.length, BigInt(decoy.length), false);
	exta.set(decoy, 16 + extaId.length);

	const chunks = [
		chunk("CHNKHead", new Uint8Array(40)),
		chunk("CHNKExta", exta),
		chunk("CHNKSQLi", database),
		chunk("CHNKFoot", new Uint8Array(0)),
	];
	const total = 24 + chunks.reduce((sum, c) => sum + c.length, 0);
	const out = new Uint8Array(total);
	out.set(new TextEncoder().encode("CSFCHUNK"), 0);
	const view = new DataView(out.buffer);
	view.setBigUint64(8, BigInt(total), false);
	view.setBigUint64(16, BigInt(24), false);
	let at = 24;
	for (const c of chunks) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}

describe("clipToPngEngine", () => {
	it("probes successfully", async () => {
		expect(await clipToPngEngine.probe()).toBe(true);
	});

	it("extracts the CanvasPreview PNG from the SQLi chunk of a CSFCHUNK file", async () => {
		const preview = fakePng(20_000, 1);
		const decoy = fakePng(60_000, 2);
		const clip = buildClip(await buildDatabase([preview]), decoy);

		const output = await clipToPngEngine.run(clip.buffer, {}, () => {});
		expect(new Uint8Array(output)).toEqual(preview);
	});

	it("still finds the database when a chunk before it is damaged", async () => {
		const preview = fakePng(9_000, 3);
		const clip = buildClip(await buildDatabase([preview]), fakePng(100, 4));
		// Corrupt the Head chunk's size so the chunk walk cannot continue.
		new DataView(clip.buffer).setUint32(24 + 8, 0x7fffffff, false);

		const output = await clipToPngEngine.run(clip.buffer, {}, () => {});
		expect(new Uint8Array(output)).toEqual(preview);
	});

	it("rejects files that are not .clip files as UNSUPPORTED_INPUT", async () => {
		const buffer = new Uint8Array(128);
		buffer.set(
			new TextEncoder().encode("This is not a Clip Studio Paint file!"),
		);
		await expect(
			clipToPngEngine.run(buffer.buffer, {}, () => {}),
		).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/not a Clip Studio Paint file/),
		});
	});

	it("reports a file without a stored preview as UNSUPPORTED_INPUT", async () => {
		const clip = buildClip(await buildDatabase([]), fakePng(100, 5));
		await expect(
			clipToPngEngine.run(clip.buffer, {}, () => {}),
		).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/no stored canvas preview/),
		});
	});

	it("reports a CSFCHUNK file with no database as CORRUPT_INPUT", async () => {
		const header = new Uint8Array(64);
		header.set(new TextEncoder().encode("CSFCHUNK"), 0);
		await expect(
			clipToPngEngine.run(header.buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });
	});
});
