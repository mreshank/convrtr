import { describe, expect, it } from "vitest";
import { solToJsonEngine } from "../index";
import { convertSolToJson, parseSol } from "../parser";

const enc = new TextEncoder();

function u16(n: number): number[] {
	return [(n >> 8) & 0xff, n & 0xff];
}

function u32(n: number): number[] {
	return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function f64(n: number): number[] {
	const b = new Uint8Array(8);
	new DataView(b.buffer).setFloat64(0, n, false);
	return [...b];
}

/**
 * A .sol file laid out the way Flash Player writes one: 00 BF, length,
 * "TCSO", the six bytes 00 04 00 00 00 00, the name, three zero bytes and the
 * AMF version, then the body.
 */
function buildSol(name: string, amfVersion: 0 | 3, body: number[]): Uint8Array {
	const nameBytes = enc.encode(name);
	const rest = [
		...enc.encode("TCSO"),
		0x00,
		0x04,
		0x00,
		0x00,
		0x00,
		0x00,
		...u16(nameBytes.length),
		...nameBytes,
		0x00,
		0x00,
		0x00,
		amfVersion,
		...body,
	];
	return new Uint8Array([0x00, 0xbf, ...u32(rest.length), ...rest]);
}

/** AMF0 body: u16 name, value, then the trailing 0x00 every entry carries. */
function amf0Entry(key: string, value: number[]): number[] {
	const k = enc.encode(key);
	return [...u16(k.length), ...k, ...value, 0x00];
}

const amf0 = {
	num: (n: number) => [0x00, ...f64(n)],
	bool: (b: boolean) => [0x01, b ? 1 : 0],
	str: (s: string) => {
		const b = enc.encode(s);
		return [0x02, ...u16(b.length), ...b];
	},
	obj: (props: Array<[string, number[]]>) => [
		0x03,
		...props.flatMap(([k, v]) => {
			const b = enc.encode(k);
			return [...u16(b.length), ...b, ...v];
		}),
		0x00,
		0x00,
		0x09,
	],
	strict: (items: number[][]) => [0x0a, ...u32(items.length), ...items.flat()],
	date: (ms: number) => [0x0b, ...f64(ms), 0x00, 0x00],
	nul: () => [0x05],
	ref: (i: number) => [0x07, ...u16(i)],
};

function u29(n: number): number[] {
	if (n < 0x80) return [n];
	if (n < 0x4000) return [0x80 | (n >> 7), n & 0x7f];
	if (n < 0x200000)
		return [0x80 | (n >> 14), 0x80 | ((n >> 7) & 0x7f), n & 0x7f];
	return [
		0x80 | ((n >> 22) & 0x7f),
		0x80 | ((n >> 15) & 0x7f),
		0x80 | ((n >> 8) & 0x7f),
		n & 0xff,
	];
}

/** AMF3 writer that shares one string table, as Flash Player does. */
function amf3Writer() {
	const table = new Map<string, number>();
	const str = (s: string): number[] => {
		if (s === "") return [0x01];
		const known = table.get(s);
		if (known !== undefined) return u29(known << 1);
		table.set(s, table.size);
		const b = enc.encode(s);
		return [...u29((b.length << 1) | 1), ...b];
	};
	return {
		entry: (key: string, value: () => number[]) => {
			const k = str(key);
			return [...k, ...value(), 0x00];
		},
		int: (n: number) => [0x04, ...u29(n < 0 ? n + 0x20000000 : n)],
		dbl: (n: number) => [0x05, ...f64(n)],
		str: (s: string) => [0x06, ...str(s)],
		tru: () => [0x03],
		fls: () => [0x02],
		nul: () => [0x01],
		date: (ms: number) => [0x08, 0x01, ...f64(ms)],
		dense: (items: Array<() => number[]>) => [
			0x09,
			...u29((items.length << 1) | 1),
			0x01,
			...items.flatMap((f) => f()),
		],
		/** Anonymous dynamic object: no class name, no sealed members. */
		dyn: (props: Array<[string, () => number[]]>) => [
			0x0a,
			0x0b,
			0x01,
			...props.flatMap(([k, v]) => [...str(k), ...v()]),
			0x01,
		],
		/** Typed object with sealed members (inline traits). */
		sealed: (cls: string, props: Array<[string, () => number[]]>) => [
			0x0a,
			...u29((props.length << 4) | 0x03),
			...str(cls),
			...props.flatMap(([k]) => str(k)),
			...props.flatMap(([, v]) => v()),
		],
		objRef: (i: number) => [0x0a, ...u29(i << 1)],
	};
}

function decode(buf: ArrayBuffer): unknown {
	return JSON.parse(new TextDecoder().decode(buf));
}

function asBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer;
}

describe("sol parser", () => {
	it("decodes an AMF0 save with every value followed by its 0x00 byte", () => {
		const sol = buildSol("SFH_save", 0, [
			...amf0Entry("highScore", amf0.num(9999)),
			...amf0Entry("playerName", amf0.str("Hero")),
			...amf0Entry("isCompleted", amf0.bool(true)),
			...amf0Entry(
				"inventory",
				amf0.obj([
					["sword", amf0.num(1)],
					["items", amf0.strict([amf0.str("a"), amf0.str("b")])],
				]),
			),
			...amf0Entry("savedAt", amf0.date(Date.UTC(2009, 4, 1))),
			...amf0Entry("checkpoint", amf0.nul()),
			...amf0Entry("inventoryAgain", amf0.ref(0)),
		]);

		const parsed = parseSol(sol);
		expect(parsed.name).toBe("SFH_save");
		expect(parsed.amfVersion).toBe(0);
		expect(parsed.truncated).toBeUndefined();
		expect(parsed.data).toEqual({
			highScore: 9999,
			playerName: "Hero",
			isCompleted: true,
			inventory: { sword: 1, items: ["a", "b"] },
			savedAt: "2009-05-01T00:00:00.000Z",
			checkpoint: null,
			inventoryAgain: { sword: 1, items: ["a", "b"] },
		});
	});

	it("decodes an AMF3 save with shared string and object references", () => {
		const w = amf3Writer();
		const body = [
			...w.entry("level", () => w.int(42)),
			...w.entry("name", () => w.str("Hero")),
			...w.entry("debt", () => w.int(-5)),
			...w.entry("bigInt", () => w.int(0x0fffffff)),
			...w.entry("ratio", () => w.dbl(0.5)),
			...w.entry("flags", () => w.dense([w.tru, w.fls, w.nul])),
			...w.entry("player", () =>
				w.dyn([
					["hp", () => w.int(100)],
					// "Hero" is already in the string table, so this is a reference.
					["alias", () => w.str("Hero")],
				]),
			),
			...w.entry("pos", () =>
				w.sealed("Point", [
					["x", () => w.dbl(1.5)],
					["y", () => w.dbl(-2)],
				]),
			),
			// Object table: 0 = flags array, 1 = player, 2 = pos.
			...w.entry("playerAgain", () => w.objRef(1)),
			...w.entry("when", () => w.date(Date.UTC(2010, 0, 2))),
			// A value that is itself a string already used as a key.
			...w.entry("lastKey", () => w.str("level")),
		];
		const parsed = parseSol(buildSol("SFH_game", 3, body));

		expect(parsed.name).toBe("SFH_game");
		expect(parsed.amfVersion).toBe(3);
		expect(parsed.truncated).toBeUndefined();
		expect(parsed.data).toEqual({
			level: 42,
			name: "Hero",
			debt: -5,
			bigInt: 0x0fffffff,
			ratio: 0.5,
			flags: [true, false, null],
			player: { hp: 100, alias: "Hero" },
			pos: { x: 1.5, y: -2 },
			playerAgain: { hp: 100, alias: "Hero" },
			when: "2010-01-02T00:00:00.000Z",
			lastKey: "level",
		});
	});

	it("converts through the engine to JSON that carries the values", async () => {
		const w = amf3Writer();
		const sol = buildSol("SFH_xxx", 3, [
			...w.entry("gold", () => w.int(500)),
			...w.entry("hero", () => w.str("Ana")),
		]);
		const notices: string[] = [];
		const out = await solToJsonEngine.run(
			asBuffer(sol),
			{ pretty: false },
			() => {},
			(m) => notices.push(m),
		);
		expect(new TextDecoder().decode(out)).toBe('{"gold":500,"hero":"Ana"}');
		expect(notices).toEqual([]);
	});

	it("says so when a valid save holds no values instead of a silent {}", () => {
		const notices: string[] = [];
		const out = convertSolToJson(
			asBuffer(buildSol("SFH_empty", 0, [])),
			true,
			() => {},
			(m) => notices.push(m),
		);
		expect(decode(out)).toEqual({});
		expect(notices).toEqual([
			'This Flash save file ("SFH_empty") holds no saved values, so the JSON is an empty object.',
		]);
	});

	it("keeps decoded values and reports the rest when the body is cut short", () => {
		const full = buildSol("save", 0, [
			...amf0Entry("gold", amf0.num(500)),
			...amf0Entry("name", amf0.str("A long hero name")),
		]);
		const cut = full.subarray(0, full.length - 6);
		const notices: string[] = [];
		const out = convertSolToJson(asBuffer(cut), true, undefined, (m) =>
			notices.push(m),
		);
		expect(decode(out)).toEqual({ gold: 500 });
		expect(notices[0]).toMatch(/^Recovered 1 saved values\./);
	});

	it("classifies non-SOL input and unreadable bodies", () => {
		expect(() => parseSol(new Uint8Array(30))).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED_INPUT" }),
		);
		expect(() =>
			parseSol(enc.encode(JSON.stringify({ chats: { list: [] } }))),
		).toThrow(expect.objectContaining({ code: "UNSUPPORTED_INPUT" }));

		const garbage = buildSol("save", 3, [0x03, 0x41, 0xff]);
		expect(() => parseSol(garbage)).toThrow(
			expect.objectContaining({ code: "CORRUPT_INPUT" }),
		);
	});
});
