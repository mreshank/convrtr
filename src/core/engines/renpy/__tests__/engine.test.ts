import { deflateSync, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { rpaToZipEngine } from "../index";

/**
 * Index fixtures are real `zlib.compress(pickle.dumps(index, protocol))`
 * output from CPython 3.10, i.e. byte-for-byte what Ren'Py's archiver writes.
 * Each was produced by:
 *
 *   offset = 64
 *   for name in names:
 *       body = ("payload:" + name).encode()
 *       prefix = prefixes.get(name, b"")
 *       index[name] = [(offset ^ key, (len(prefix) + len(body)) ^ key, prefix)]
 *       offset += len(body)
 *   blob = zlib.compress(pickle.dumps(index, protocol))
 *
 * (RPA-2.0 uses two-element `(offset, length)` tuples and no key.) The
 * archive itself is assembled below with the same layout, so the offsets in
 * the pickles point at real bytes.
 */
const DATA_START = 64;

/** Ren'Py 8: pickle protocol 5 (FRAME, MEMOIZE, SHORT_BINUNICODE, TUPLE3). */
const PROTOCOL5_INDEX =
	"eJxrYJ1awgABtVM0eriLk4syC0r0igoqk6fETvHitdGW8ooDEs4MU9qnJPYIZeYmpqcW6yelKxTl5+fqFeSlg5TJgZQFg5SxdAb4uYOVCiSWpmTm65dkHF6Zm6qXnw5WqABSGAokMpiBakr1ABPJKeI=";
const PROTOCOL5_NAMES = [
	"script.rpyc",
	"images/bg room.png",
	"audio/théme.ogg",
];
const PROTOCOL5_PREFIXES: Record<string, Uint8Array> = {
	"images/bg room.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
};

/**
 * Protocol 2 with 80 files and a key above 2^31: past 256 memo slots it
 * switches to LONG_BINPUT, masked offsets become LONG1, and Python 3 `bytes`
 * prefixes are `_codecs.encode(...)` / `builtins.bytes()` REDUCE calls.
 */
const PROTOCOL2_INDEX =
	"eJxd0nt4l3MYx/Epd1jKMSGphJrYeavJKZmcqjWHFm6zrVXTtvq0TSZTiabbIckpIaeEJCEd1ySnhJCcUoQkJAld/mJdv/sPn/uv57me6/V8ruf6vp9JrRqQ1LOofVJS0siSqvK0Eenp6anjxtaXYT9FK5OFqxZsSTL5Z9+lrLi4tK6israiurg4ubS+trwmGa1TCrF/I6SEJjISE20UB5gs+9/EqBZ7INvMhD1IkWwyJdi2bLMS9mBFO5OqYNuzzU7YQxSHmowP9jC2OQl7uOIIk37BHsk2N2E7KI4y6RVsR7a9E/ZoxTEmOQm7PnGUZWOGl5fVJJdX77tJxrFFyS3vFeYPKhjWtbCgfyY6FbVpeVBZ0nLaGThuKjoX4vhGdOH9Pon9ropuJl3Ct5zANi9huytONNnRzPYkshn+C5ys6GGyJ9iebL11iuIUk83B9mLrrU9VnGYyL9hUtt46TZFusijYDLbeOlORZTI72Gy23jpHkWtSHmxvtt66jyLPZHCwp7P11n0VZ5gMC/ZMtt7tLMXZJt2DPYetd+unONekXbD9yWZ6t/MU+SYdgz2frXcboLjAZOtKthey9W4XKS42WRfsJWy920DFIJONwQ5m690KFENMmoMtZOvdLlVcZjIt2MvZercrFENNZgZbxNa7DVNcadIQ7FVsvdvVCjUZEOw1bL1bseJakyHBlpDN8m6lijKTvsEOZ+vdyhUjTCTYkWy92yhFhcmuJrbXsfVuoxWVLSjYKrberVoxxmRNsGPZejcoxpksCLaGrXerVdSZLAn2erbebbziBpPJwdaz9W43KiaYjA72JrberUFxs0ldsBPJZnu3SYrJJsXB3sLWu01R3GqSEuxtbL3bVEWjSVawt7P1btMUZtI52DvYerc7FXeZbF/O9m623m264h6T3cHOYOvd7lXMNNkU7H1svdv9igdM5gb7IFvv9pBilsn0YB9m691mKx4xmRXso2RzvNtjijkmZcE+zta7PaF40mRgsE+x9W5PK+aaDA32GbbebZ7iWZNuwT7H1rs9r5hv0jbYF9h6twWKF006BLuQrXd7SbHI5N8VbF9m691eUbxqsjbYxWy922uKJSYbgl3K1rstUyw3aQp2Bdlc77ZS0WTSGOwqtt6tWfG6yYxgV7P1bm8o1phMCPZNtt7tLcXbJvnBvsPWu72rWGuSFux7bL3bOsX7JnnBfsDWu32oWG/SOtiP2Hq3jxWfmOxcynYDW+/2qWKjyd5gP2Pr3T5XfGGyOtgvyfb2bl8pNpnMD/Zrtt5ts2KLyeJgv2Hr3b5VbDWZE+x3bL3b94ofTCqC3cbWu/2o2G5SE+xPbL3bDsXPJhrsL2y926+KnSY9gv2NrXfbpfjdJCPY3Wy92x+KPSadgv2TrXf7S/G3ybZlbPeW1KX+BwW+VXM=";
const PROTOCOL2_NAMES = Array.from(
	{ length: 80 },
	(_, i) => `game/f${String(i).padStart(3, "0")}.rpyc`,
);
const PROTOCOL2_PREFIXES: Record<string, Uint8Array> = {
	"game/f007.rpyc": new TextEncoder().encode("RENPY RPC2"),
};

/** RPA-2.0 (Ren'Py 6): no key, two-element segments. */
const V2_INDEX =
	"eJxrYKotZNCI4GZgYMgvKMnMzyvWKyqoLGSMLWTydvAWbitkTozgBUqml2bqpxUl5qbqFeSlF7LEFrJ6B3uLthWyJZbqAQCYERO1";
const V2_NAMES = ["options.rpy", "gui/frame.png"];

const encoder = new TextEncoder();

function base64(text: string): Uint8Array {
	return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function body(name: string): Uint8Array {
	return encoder.encode(`payload:${name}`);
}

function buildRpa(
	headerFor: (indexOffset: number) => string,
	names: string[],
	compressedIndex: Uint8Array,
): ArrayBuffer {
	const bodies = names.map(body);
	const indexOffset =
		DATA_START + bodies.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(indexOffset + compressedIndex.length);
	out.set(encoder.encode(headerFor(indexOffset)), 0);
	let at = DATA_START;
	for (const part of bodies) {
		out.set(part, at);
		at += part.length;
	}
	out.set(compressedIndex, indexOffset);
	return out.buffer;
}

const hex = (value: number, width: number) =>
	value.toString(16).padStart(width, "0");

async function extract(archive: ArrayBuffer) {
	const result = await rpaToZipEngine.run(archive, {}, () => {});
	return unzipSync(new Uint8Array(result));
}

function expectContents(
	files: Record<string, Uint8Array>,
	names: string[],
	prefixes: Record<string, Uint8Array> = {},
) {
	expect(Object.keys(files).sort()).toEqual([...names].sort());
	for (const name of names) {
		const prefix = prefixes[name] ?? new Uint8Array(0);
		const expected = new Uint8Array([...prefix, ...body(name)]);
		expect(files[name]).toEqual(expected);
	}
}

describe("rpaToZipEngine", () => {
	it("probes successfully", async () => {
		expect(await rpaToZipEngine.probe()).toBe(true);
	});

	it("unpacks a Ren'Py 8 RPA-3.0 archive (zlib index, pickle protocol 5)", async () => {
		const archive = buildRpa(
			(offset) => `RPA-3.0 ${hex(offset, 16)} ${hex(0x1a2b3c4d, 8)}\n`,
			PROTOCOL5_NAMES,
			base64(PROTOCOL5_INDEX),
		);
		expectContents(await extract(archive), PROTOCOL5_NAMES, PROTOCOL5_PREFIXES);
	});

	it("unpacks a protocol 2 index with LONG_BINPUT, LONG1 offsets and REDUCE'd bytes", async () => {
		const archive = buildRpa(
			(offset) => `RPA-3.0 ${hex(offset, 16)} ${hex(0xdeadbeef, 8)}\n`,
			PROTOCOL2_NAMES,
			base64(PROTOCOL2_INDEX),
		);
		expectContents(await extract(archive), PROTOCOL2_NAMES, PROTOCOL2_PREFIXES);
	});

	it("unpacks RPA-2.0 archives, which have no key", async () => {
		const archive = buildRpa(
			(offset) => `RPA-2.0 ${hex(offset, 16)}\n`,
			V2_NAMES,
			base64(V2_INDEX),
		);
		expectContents(await extract(archive), V2_NAMES);
	});

	it("reads the RPA-3.2 key from the token after the extra field", async () => {
		const archive = buildRpa(
			(offset) =>
				`RPA-3.2 ${hex(offset, 16)} ${hex(0x12345678, 8)} ${hex(0x1a2b3c4d, 8)}\n`,
			PROTOCOL5_NAMES,
			base64(PROTOCOL5_INDEX),
		);
		expectContents(await extract(archive), PROTOCOL5_NAMES, PROTOCOL5_PREFIXES);
	});

	it("still accepts a raw-DEFLATE index from third-party packers", async () => {
		// { "a.txt": [(64 ^ 0x42, 13 ^ 0x42, None)] } in protocol 2 opcodes.
		const name = encoder.encode("a.txt");
		const pickle = new Uint8Array([
			0x80,
			0x02,
			0x7d,
			0x71,
			0x00,
			0x58,
			name.length,
			0,
			0,
			0,
			...name,
			0x71,
			0x01,
			0x5d,
			0x71,
			0x02,
			0x4b,
			64 ^ 0x42,
			0x4b,
			13 ^ 0x42,
			0x4e,
			0x87,
			0x71,
			0x03,
			0x61,
			0x73,
			0x2e,
		]);
		const archive = buildRpa(
			(offset) => `RPA-3.0 ${hex(offset, 16)} ${hex(0x42, 8)}\n`,
			["a.txt"],
			deflateSync(pickle),
		);
		expectContents(await extract(archive), ["a.txt"]);
	});

	it("classifies non-RPA input as UNSUPPORTED_INPUT", async () => {
		await expect(
			rpaToZipEngine.run(new Uint8Array([1, 2, 3]).buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });

		const notRpa = encoder.encode("PK\u0003\u0004 definitely a zip file\n");
		await expect(
			rpaToZipEngine.run(notRpa.buffer as ArrayBuffer, {}, () => {}),
		).rejects.toMatchObject({
			code: "UNSUPPORTED_INPUT",
			message: expect.stringMatching(/not a Ren'Py archive/),
		});

		const zix = encoder.encode("ZiX-12B 0000000000000040 deadbeef\n");
		await expect(
			rpaToZipEngine.run(zix.buffer as ArrayBuffer, {}, () => {}),
		).rejects.toMatchObject({ code: "UNSUPPORTED_INPUT" });
	});

	it("classifies a truncated archive as CORRUPT_INPUT", async () => {
		const full = new Uint8Array(
			buildRpa(
				(offset) => `RPA-3.0 ${hex(offset, 16)} ${hex(0x1a2b3c4d, 8)}\n`,
				PROTOCOL5_NAMES,
				base64(PROTOCOL5_INDEX),
			),
		);

		// Cut inside the index: the header still points at it.
		const cutIndex = full.slice(0, full.length - 20);
		await expect(
			rpaToZipEngine.run(cutIndex.buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });

		// Cut before the index: the header points past the end.
		const cutBody = full.slice(0, DATA_START + 4);
		await expect(
			rpaToZipEngine.run(cutBody.buffer, {}, () => {}),
		).rejects.toMatchObject({ code: "CORRUPT_INPUT" });
	});
});
