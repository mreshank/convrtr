import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { WriteChunk } from "../../types";
import { pckToZipEngine } from "../index";

type PackFile = { path: string; data: string; flags?: number };

const PACK_DIR_ENCRYPTED = 1;
const PACK_REL_FILEBASE = 2;
const PACK_FILE_ENCRYPTED = 1;

/** Little-endian byte builder with back-patching, like Godot's FileAccess. */
class Writer {
	private bytes: number[] = [];

	get length() {
		return this.bytes.length;
	}
	u32(value: number) {
		for (let i = 0; i < 4; i++) this.bytes.push((value >>> (8 * i)) & 0xff);
	}
	u64(value: number) {
		this.u32(value % 2 ** 32);
		this.u32(Math.floor(value / 2 ** 32));
	}
	raw(data: Uint8Array) {
		for (const byte of data) this.bytes.push(byte);
	}
	pad(alignment: number) {
		while (this.bytes.length % alignment !== 0) this.bytes.push(0);
	}
	patchU64(at: number, value: number) {
		const patch = new Writer();
		patch.u64(value);
		this.bytes.splice(at, 8, ...patch.bytes);
	}
	finish() {
		return new Uint8Array(this.bytes);
	}
}

const encoder = new TextEncoder();

/** path_len counts the NUL padding to 4 bytes, as Godot's exporter writes it. */
function writeEntry(
	w: Writer,
	file: PackFile,
	offset: number,
	size: number,
	withFlags: boolean,
) {
	const path = encoder.encode(file.path);
	const padded = Math.ceil(path.length / 4) * 4;
	w.u32(padded);
	w.raw(path);
	w.pad(4);
	w.u64(offset);
	w.u64(size);
	w.raw(new Uint8Array(16)); // md5
	if (withFlags) w.u32(file.flags ?? 0);
}

/** Godot 3 (format 1): directory after the header, offsets from pack start. */
function buildV1(files: PackFile[]): Uint8Array {
	const payloads = files.map((f) => encoder.encode(f.data));
	const dirSize = files.reduce(
		(sum, f) => sum + 4 + Math.ceil(encoder.encode(f.path).length / 4) * 4 + 32,
		0,
	);
	const w = new Writer();
	w.u32(0x43504447);
	w.u32(1);
	w.u32(3);
	w.u32(5);
	w.u32(1);
	for (let i = 0; i < 16; i++) w.u32(0);
	w.u32(files.length);
	let offset = w.length + dirSize;
	files.forEach((file, i) => {
		const size = payloads[i]?.length ?? 0;
		writeEntry(w, file, offset, size, false);
		offset += size;
	});
	for (const payload of payloads) w.raw(payload);
	return w.finish();
}

/** Godot 4.0-4.3 (format 2): flags + absolute file_base, offsets from it. */
function buildV2(files: PackFile[], packFlags = 0): Uint8Array {
	const payloads = files.map((f) => encoder.encode(f.data));
	const w = new Writer();
	w.u32(0x43504447);
	w.u32(2);
	w.u32(4);
	w.u32(2);
	w.u32(0);
	w.u32(packFlags);
	const fileBaseAt = w.length;
	w.u64(0);
	for (let i = 0; i < 16; i++) w.u32(0);
	w.u32(files.length);
	let offset = 0;
	files.forEach((file, i) => {
		const size = payloads[i]?.length ?? 0;
		writeEntry(w, file, offset, size, true);
		offset += size;
	});
	w.pad(16);
	w.patchU64(fileBaseAt, w.length);
	for (const payload of payloads) w.raw(payload);
	return w.finish();
}

/**
 * Godot 4.4+ (format 3): an extra dir_offset before the reserved block,
 * file data first, directory last. file_base and dir_offset are relative to
 * the pack start.
 */
function buildV3(files: PackFile[], packFlags = PACK_REL_FILEBASE): Uint8Array {
	const payloads = files.map((f) => encoder.encode(f.data));
	const w = new Writer();
	w.u32(0x43504447);
	w.u32(3);
	w.u32(4);
	w.u32(4);
	w.u32(1);
	w.u32(packFlags);
	const fileBaseAt = w.length;
	w.u64(0);
	const dirOffsetAt = w.length;
	w.u64(0);
	for (let i = 0; i < 16; i++) w.u32(0);
	w.pad(16);

	const fileBase = w.length;
	w.patchU64(fileBaseAt, fileBase);
	const offsets: number[] = [];
	for (const payload of payloads) {
		offsets.push(w.length - fileBase);
		w.raw(payload);
		w.pad(16);
	}

	w.patchU64(dirOffsetAt, w.length);
	w.u32(files.length);
	files.forEach((file, i) => {
		writeEntry(w, file, offsets[i] ?? 0, payloads[i]?.length ?? 0, true);
	});
	return w.finish();
}

const SAMPLE: PackFile[] = [
	{ path: "res://project.binary", data: "ECFG binary settings" },
	{
		path: "res://scripts/main.gd",
		data: 'extends Node\nfunc _ready():\n\tprint("Hello Godot")',
	},
	{ path: "res://.godot/imported/icon.svg-1234.ctex", data: "GST2 texture" },
];

const EXPECTED = {
	"project.binary": "ECFG binary settings",
	"scripts/main.gd": 'extends Node\nfunc _ready():\n\tprint("Hello Godot")',
	".godot/imported/icon.svg-1234.ctex": "GST2 texture",
};

function decodeAll(files: Record<string, Uint8Array>) {
	const decoder = new TextDecoder();
	return Object.fromEntries(
		Object.entries(files).map(([name, data]) => [name, decoder.decode(data)]),
	);
}

async function extract(pck: Uint8Array, onNotice?: (m: string) => void) {
	const result = await pckToZipEngine.run(
		pck.slice().buffer,
		{},
		() => {},
		onNotice,
	);
	return decodeAll(unzipSync(new Uint8Array(result)));
}

/** Runs the streaming path into an in-memory sink, honouring positions. */
async function extractStreamed(pck: Uint8Array) {
	const writes: WriteChunk[] = [];
	const sink = new WritableStream<WriteChunk>({
		write(chunk) {
			writes.push({ ...chunk, data: chunk.data.slice() });
		},
	});
	await pckToZipEngine.runStream(new Blob([pck.slice()]), {}, () => {}, sink);
	const size = Math.max(...writes.map((w) => w.position + w.data.length));
	const out = new Uint8Array(size);
	for (const w of writes) out.set(w.data, w.position);
	return decodeAll(unzipSync(out));
}

describe("pckToZipEngine", () => {
	it("probes successfully", async () => {
		expect(await pckToZipEngine.probe()).toBe(true);
	});

	it("unpacks a Godot 3 pack (format 1)", async () => {
		expect(await extract(buildV1(SAMPLE))).toEqual(EXPECTED);
	});

	it("unpacks a Godot 4.0-4.3 pack (format 2) with a file_base", async () => {
		expect(await extract(buildV2(SAMPLE))).toEqual(EXPECTED);
		expect(await extract(buildV2(SAMPLE, PACK_REL_FILEBASE))).toEqual(EXPECTED);
	});

	it("unpacks a Godot 4.4+ pack (format 3) whose directory is at dir_offset", async () => {
		// Godot 4.4+ may also store paths without the res:// prefix.
		const files = [...SAMPLE, { path: "assets/config.json", data: "{}" }];
		expect(await extract(buildV3(files))).toEqual({
			...EXPECTED,
			"assets/config.json": "{}",
		});
	});

	it("streams a format 3 pack from a Blob to the sink", async () => {
		expect(await extractStreamed(buildV3(SAMPLE))).toEqual(EXPECTED);
	});

	it("skips encrypted files with a notice and keeps the rest", async () => {
		const notices: string[] = [];
		const files = [
			...SAMPLE,
			{ path: "res://secret.gd", data: "xxxx", flags: PACK_FILE_ENCRYPTED },
		];
		expect(await extract(buildV3(files), (m) => notices.push(m))).toEqual(
			EXPECTED,
		);
		expect(notices.join(" ")).toMatch(/1 encrypted file/);
	});

	it("refuses an encrypted directory as UNSUPPORTED_INPUT", async () => {
		await expect(
			extract(buildV3(SAMPLE, PACK_REL_FILEBASE | PACK_DIR_ENCRYPTED)),
		).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/encrypted/),
		});
	});

	it("classifies non-pack input as UNSUPPORTED_INPUT", async () => {
		await expect(extract(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
		});
		await expect(extract(new Uint8Array(120).fill(0x55))).rejects.toMatchObject(
			{ code: "UNSUPPORTED_INPUT", message: expect.stringMatching(/GDPC/) },
		);
	});

	it("classifies a truncated format 3 pack as CORRUPT_INPUT", async () => {
		const full = buildV3(SAMPLE);
		// The directory is at the end, so any truncation loses it.
		await expect(
			extract(full.slice(0, full.length - 10)),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });
		await expect(extract(full.slice(0, 200))).rejects.toMatchObject({
			code: "CORRUPT_INPUT",
		});
	});
});
