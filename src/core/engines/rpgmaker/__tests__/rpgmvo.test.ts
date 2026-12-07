import { describe, expect, it } from "vitest";
import { rpgmvoToOggEngine } from "../index";
import { restoreOggHead } from "../parser";

/**
 * Regression tests for production "The 16-byte encryption key is required to
 * decrypt audio" failures. The tool has no field for a key, so every .rpgmvo
 * conversion failed. The 16 encrypted bytes are now rebuilt from the Ogg
 * page structure and checked against the page CRC.
 */

/** Bitwise Ogg CRC-32 (poly 0x04c11db7), independent of the engine's table. */
function oggCrc(page: Uint8Array): number {
	let crc = 0;
	for (const byte of page) {
		crc ^= byte << 24;
		for (let bit = 0; bit < 8; bit++) {
			crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
		}
	}
	return crc >>> 0;
}

function oggPage(options: {
	headerType: number;
	granule: number;
	serial: number;
	sequence: number;
	packets: Uint8Array[];
}): Uint8Array {
	const lacing: number[] = [];
	for (const packet of options.packets) {
		let left = packet.length;
		while (left >= 255) {
			lacing.push(255);
			left -= 255;
		}
		lacing.push(left);
	}
	const bodyLength = options.packets.reduce((n, p) => n + p.length, 0);
	const page = new Uint8Array(27 + lacing.length + bodyLength);
	const view = new DataView(page.buffer);
	page.set([0x4f, 0x67, 0x67, 0x53], 0);
	page[4] = 0;
	page[5] = options.headerType;
	view.setBigUint64(6, BigInt(options.granule), true);
	view.setUint32(14, options.serial, true);
	view.setUint32(18, options.sequence, true);
	page[26] = lacing.length;
	page.set(lacing, 27);
	let at = 27 + lacing.length;
	for (const packet of options.packets) {
		page.set(packet, at);
		at += packet.length;
	}
	view.setUint32(22, oggCrc(page), true);
	return page;
}

function filled(length: number, seed: number): Uint8Array {
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) out[i] = (i * 37 + seed * 101) & 0xff;
	return out;
}

/** A small but structurally real Ogg Vorbis file: three pages. */
function buildOgg(serial: number, pages = 3): Uint8Array {
	const identification = filled(30, 1);
	identification.set([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73]); // \x01vorbis
	const parts = [
		oggPage({
			headerType: 0x02,
			granule: 0,
			serial,
			sequence: 0,
			packets: [identification],
		}),
	];
	if (pages > 1) {
		parts.push(
			oggPage({
				headerType: 0x00,
				granule: 0,
				serial,
				sequence: 1,
				packets: [filled(120, 2), filled(900, 3)],
			}),
		);
	}
	if (pages > 2) {
		parts.push(
			oggPage({
				headerType: 0x04,
				granule: 44100,
				serial,
				sequence: 2,
				packets: [filled(400, 4)],
			}),
		);
	}
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

const KEY_HEX = "d41d8cd98f00b204e9800998ecf8427e";
const KEY = Uint8Array.from(KEY_HEX.match(/../g) ?? [], (h) =>
	Number.parseInt(h, 16),
);

function encryptRpgmv(plain: Uint8Array): ArrayBuffer {
	const out = new Uint8Array(16 + plain.length);
	out.set([
		0x52, 0x50, 0x47, 0x4d, 0x56, 0x00, 0x00, 0x00, 0x00, 0x03, 0x01, 0x00,
		0x00, 0x00, 0x00, 0x00,
	]);
	for (let i = 0; i < 16; i++) out[16 + i] = (plain[i] ?? 0) ^ (KEY[i] ?? 0);
	out.set(plain.subarray(16), 32);
	return out.buffer;
}

describe("rpgmvoToOggEngine", () => {
	it("restores the OGG bit-for-bit without a key", async () => {
		const ogg = buildOgg(0x5a3c91e7);
		const restored = await rpgmvoToOggEngine.run(
			encryptRpgmv(ogg),
			{},
			() => {},
		);
		expect(new Uint8Array(restored)).toEqual(ogg);
	});

	it("still decrypts with an explicit key", async () => {
		const ogg = buildOgg(0x01020304);
		const restored = await rpgmvoToOggEngine.run(
			encryptRpgmv(ogg),
			{ key: KEY_HEX },
			() => {},
		);
		expect(new Uint8Array(restored)).toEqual(ogg);
	});

	it("ignores a wrong key that would have produced a broken file", async () => {
		const ogg = buildOgg(0xdeadbeef);
		const restored = await rpgmvoToOggEngine.run(
			encryptRpgmv(ogg),
			{ key: "00112233445566778899aabbccddeeff" },
			() => {},
		);
		expect(new Uint8Array(restored)).toEqual(ogg);
	});

	it("recovers the serial from the page CRC when there is no second page", () => {
		const ogg = buildOgg(0x7700abcd, 1);
		const encrypted = new Uint8Array(encryptRpgmv(ogg));
		expect(restoreOggHead(encrypted.subarray(16))).toEqual(ogg);
	});

	it("reports a damaged first page as CORRUPT_INPUT", async () => {
		const ogg = buildOgg(0x11111111);
		ogg[40] = (ogg[40] ?? 0) ^ 0xff; // inside the identification packet
		await expect(
			rpgmvoToOggEngine.run(encryptRpgmv(ogg), {}, () => {}),
		).rejects.toMatchObject({ name: "InputError", code: "CORRUPT_INPUT" });
	});

	it("reports an .rpgmvo that holds no Ogg audio as UNSUPPORTED_INPUT", async () => {
		const notOgg = filled(4096, 9);
		await expect(
			rpgmvoToOggEngine.run(encryptRpgmv(notOgg), {}, () => {}),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
	});

	it("reports a file without the RPGMV marker as UNSUPPORTED_INPUT", async () => {
		const ogg = buildOgg(0x22222222);
		await expect(
			rpgmvoToOggEngine.run(ogg.buffer as ArrayBuffer, {}, () => {}),
		).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/RPGMV marker/),
		});
	});
});
