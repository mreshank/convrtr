import { describe, expect, it } from "vitest";
import { pkgToMp4Engine } from "../index";

/**
 * Builds a package exactly as Wallpaper Engine writes it (and RePKG reads
 * it): a length-prefixed magic, a length-prefixed name plus int32 offset and
 * size per entry, and offsets counted from the end of that header.
 */
function buildPkg(
	files: { name: string; data: Uint8Array }[],
	magic = "PKGV0001",
): ArrayBuffer {
	const encoder = new TextEncoder();
	const out: number[] = [];
	const u32 = (value: number) => {
		for (let i = 0; i < 4; i++) out.push((value >>> (8 * i)) & 0xff);
	};
	const str = (value: string) => {
		const bytes = encoder.encode(value);
		u32(bytes.length);
		out.push(...bytes);
	};

	str(magic);
	u32(files.length);
	let offset = 0;
	for (const file of files) {
		str(file.name);
		u32(offset);
		u32(file.data.length);
		offset += file.data.length;
	}
	for (const file of files) out.push(...file.data);
	return new Uint8Array(out).buffer;
}

const fakeVideo = new Uint8Array([
	0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);
const projectJson = new TextEncoder().encode('{"title":"Anime Wallpaper"}');

describe("pkgToMp4Engine", () => {
	it("probes successfully", async () => {
		expect(await pkgToMp4Engine.probe()).toBe(true);
	});

	it.each(["PKGV0001", "PKGV0002", "PKGV0019", "PKGV0022"])(
		"extracts the MP4 from a %s package",
		async (magic) => {
			const pkg = buildPkg(
				[
					{ name: "project.json", data: projectJson },
					{ name: "materials/video.mp4", data: fakeVideo },
				],
				magic,
			);
			const output = await pkgToMp4Engine.run(pkg, {}, () => {});
			expect(new Uint8Array(output)).toEqual(fakeVideo);
		},
	);

	it("rejects non-PKGV files as UNSUPPORTED_INPUT, without garbled bytes in the message", async () => {
		const badBytes = new TextEncoder().encode("NOT_A_PKG_FILE_AT_ALL");
		const error = await pkgToMp4Engine
			.run(badBytes.buffer as ArrayBuffer, {}, () => {})
			.catch((e: unknown) => e);
		expect(error).toMatchObject({
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/not a Wallpaper Engine package/),
		});
		// biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence
		expect((error as Error).message).not.toMatch(/[\u0000-\u001f]/);

		const wrongMagic = buildPkg([], "PKGX0001");
		await expect(
			pkgToMp4Engine.run(wrongMagic, {}, () => {}),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
	});

	it("rejects packages without an MP4 as UNSUPPORTED_INPUT", async () => {
		const sceneOnly = buildPkg([
			{ name: "scene.json", data: new Uint8Array([1, 2, 3]) },
		]);
		await expect(
			pkgToMp4Engine.run(sceneOnly, {}, () => {}),
		).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/contains no MP4 video/),
		});
	});

	it("rejects a truncated package as CORRUPT_INPUT", async () => {
		const full = new Uint8Array(
			buildPkg([
				{ name: "project.json", data: projectJson },
				{ name: "video.mp4", data: fakeVideo },
			]),
		);
		await expect(
			pkgToMp4Engine.run(full.slice(0, full.length - 4).buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });
		await expect(
			pkgToMp4Engine.run(full.slice(0, 30).buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });
	});
});
