import { inflateSync, unzlibSync, type Zippable, zipSync } from "fflate";
import { isPrecompressed } from "@/core/io/zip";
import { InputError } from "@/core/pipeline/input-error";

/**
 * Ren'Py archive (.rpa) reader.
 *
 * Layout, as written by Ren'Py's own archiver and read by `renpy/loader.py`:
 *
 *   RPA-3.0 <index offset, 16 hex> <key, 8 hex>\n
 *   ...file bytes...
 *   <zlib.compress(pickle.dumps(index))>        (at the index offset, to EOF)
 *
 * The index is a pickled `dict[str, list[tuple]]` mapping each archived path
 * to one or more `(offset, length[, prefix])` segments. In RPA-3.x the offset
 * and length are XORed with the header key; RPA-2.0 has no key.
 *
 * Two details that the first version of this parser got wrong, and which made
 * every real archive fail:
 *
 * - The index is a zlib stream (2-byte header, Adler-32 trailer), not raw
 *   DEFLATE. `fflate.inflateSync` only reads raw DEFLATE.
 * - Ren'Py 7 pickles the index with protocol 2 and Ren'Py 8 with the highest
 *   protocol of its Python 3 runtime (5). Both memoise every object
 *   (BINPUT/MEMOIZE), use TUPLE3 for the segments, and protocol 4+ adds
 *   FRAME and SHORT_BINUNICODE. A partial opcode table desynchronises on the
 *   first one it does not know, so the VM below follows the full pickle spec
 *   for every opcode that can describe plain data.
 */

// ---------------------------------------------------------------------------
// Pickle VM
// ---------------------------------------------------------------------------

/** A `module.name` reference produced by GLOBAL / STACK_GLOBAL. */
class PickleGlobal {
	constructor(
		readonly module: string,
		readonly name: string,
	) {}
}

/** An instance of a class this reader does not model. Kept opaque. */
class PickleObject {
	constructor(readonly cls: unknown) {}
}

function truncatedIndex(): InputError {
	return new InputError(
		"CORRUPT_INPUT",
		"The archive's file index ends unexpectedly. The archive is probably damaged or was not fully downloaded.",
	);
}

function malformedIndex(): InputError {
	return new InputError(
		"CORRUPT_INPUT",
		"The archive's file index is malformed. The archive is probably damaged.",
	);
}

function latin1String(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return out;
}

function latin1Bytes(text: string): Uint8Array {
	const out = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
	return out;
}

const utf8 = new TextDecoder();

/** Little-endian two's-complement integer, as LONG1/LONG4 store it. */
function decodeLong(bytes: Uint8Array): number {
	let value = 0;
	for (let i = bytes.length - 1; i >= 0; i--) {
		value = value * 256 + (bytes[i] ?? 0);
	}
	const last = bytes[bytes.length - 1];
	if (last !== undefined && last & 0x80) value -= 2 ** (8 * bytes.length);
	return value;
}

/** Decodes the body of a protocol-0 `repr()` string literal. */
function decodePythonEscapes(body: string): string {
	return body.replace(
		/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|.)/g,
		(_, esc: string) => {
			switch (esc[0]) {
				case "x":
				case "u":
				case "U":
					return String.fromCodePoint(Number.parseInt(esc.slice(1), 16));
				case "n":
					return "\n";
				case "r":
					return "\r";
				case "t":
					return "\t";
				case "0":
				case "1":
				case "2":
				case "3":
				case "4":
				case "5":
				case "6":
				case "7":
					return String.fromCharCode(Number.parseInt(esc, 8));
				default:
					return esc;
			}
		},
	);
}

function isBuiltin(fn: unknown, ...names: string[]): fn is PickleGlobal {
	return (
		fn instanceof PickleGlobal &&
		(fn.module === "builtins" || fn.module === "__builtin__") &&
		names.includes(fn.name)
	);
}

/**
 * REDUCE for the handful of callables a data-only pickle uses. Python 3
 * pickles `bytes` at protocol 2 as `_codecs.encode(text, "latin1")`, and an
 * empty `bytes` as `builtins.bytes()`; Ren'Py 8 archives written at protocol 2
 * carry their segment prefixes that way.
 */
function reduce(fn: unknown, args: unknown): unknown {
	const list = Array.isArray(args) ? args : [];
	if (
		fn instanceof PickleGlobal &&
		fn.module === "_codecs" &&
		fn.name === "encode"
	) {
		const [text, encoding] = list;
		if (typeof text === "string") {
			return typeof encoding === "string" && /^latin-?1$/i.test(encoding)
				? latin1Bytes(text)
				: new TextEncoder().encode(text);
		}
	}
	if (isBuiltin(fn, "bytes", "bytearray")) {
		const [value] = list;
		if (value === undefined) return new Uint8Array(0);
		if (value instanceof Uint8Array) return value;
		if (Array.isArray(value)) return Uint8Array.from(value as number[]);
		if (typeof value === "string") return latin1Bytes(value);
	}
	if (isBuiltin(fn, "set", "frozenset", "list", "tuple")) {
		const [value] = list;
		return Array.isArray(value) ? [...value] : [];
	}
	return new PickleObject(fn);
}

/**
 * Evaluates a pickle stream (protocols 0 through 5) down to plain JS values.
 *
 * dict -> Map, list/tuple/set -> Array, str -> string, bytes and Python 2
 * `str` -> Uint8Array, int -> number. Arbitrary class instances become opaque
 * placeholders: nothing is ever executed, so a hostile index can at worst
 * produce garbage, never run code.
 */
export function unpickle(data: Uint8Array): unknown {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	let pos = 0;
	let stack: unknown[] = [];
	const metastack: unknown[][] = [];
	const memo = new Map<number, unknown>();

	const need = (n: number) => {
		if (n < 0 || pos + n > data.length) throw truncatedIndex();
	};
	const u8 = () => {
		need(1);
		return data[pos++] as number;
	};
	const u16 = () => {
		need(2);
		const v = view.getUint16(pos, true);
		pos += 2;
		return v;
	};
	const u32 = () => {
		need(4);
		const v = view.getUint32(pos, true);
		pos += 4;
		return v;
	};
	const i32 = () => {
		need(4);
		const v = view.getInt32(pos, true);
		pos += 4;
		return v;
	};
	const u64 = () => {
		need(8);
		const v =
			view.getUint32(pos, true) + view.getUint32(pos + 4, true) * 2 ** 32;
		pos += 8;
		return v;
	};
	const take = (n: number) => {
		need(n);
		const out = data.subarray(pos, pos + n);
		pos += n;
		return out;
	};
	const line = () => {
		const end = data.indexOf(0x0a, pos);
		if (end === -1) throw truncatedIndex();
		const text = latin1String(data.subarray(pos, end)).replace(/\r$/, "");
		pos = end + 1;
		return text;
	};
	const push = (value: unknown) => {
		stack.push(value);
	};
	const pop = () => {
		if (stack.length === 0) throw malformedIndex();
		return stack.pop();
	};
	const top = () => {
		if (stack.length === 0) throw malformedIndex();
		return stack[stack.length - 1];
	};
	const popMark = () => {
		const items = stack;
		const previous = metastack.pop();
		if (!previous) throw malformedIndex();
		stack = previous;
		return items;
	};
	const memoGet = (index: number) => {
		if (!memo.has(index)) throw malformedIndex();
		return memo.get(index);
	};
	const setPairs = (target: unknown, items: unknown[]) => {
		if (!(target instanceof Map)) return;
		for (let i = 0; i + 1 < items.length; i += 2) {
			target.set(items[i], items[i + 1]);
		}
	};

	for (;;) {
		const op = u8();
		switch (op) {
			case 0x80: // PROTO
				u8();
				break;
			case 0x95: // FRAME: length prefix only, contents follow inline
				take(8);
				break;
			case 0x2e: // STOP
				return pop();

			case 0x28: // MARK
				metastack.push(stack);
				stack = [];
				break;
			case 0x30: // POP
				if (stack.length > 0) stack.pop();
				else popMark();
				break;
			case 0x31: // POP_MARK
				popMark();
				break;
			case 0x32: // DUP
				push(top());
				break;

			case 0x4e: // NONE
				push(null);
				break;
			case 0x88: // NEWTRUE
				push(true);
				break;
			case 0x89: // NEWFALSE
				push(false);
				break;

			case 0x49: {
				// INT (text; "00"/"01" are protocol 0 booleans)
				const text = line();
				if (text === "00") push(false);
				else if (text === "01") push(true);
				else push(Number.parseInt(text, 10));
				break;
			}
			case 0x4a: // BININT
				push(i32());
				break;
			case 0x4b: // BININT1
				push(u8());
				break;
			case 0x4d: // BININT2
				push(u16());
				break;
			case 0x4c: // LONG (text)
				push(Number(line().replace(/L$/, "")));
				break;
			case 0x8a: // LONG1
				push(decodeLong(take(u8())));
				break;
			case 0x8b: // LONG4
				push(decodeLong(take(i32())));
				break;
			case 0x46: // FLOAT (text)
				push(Number.parseFloat(line()));
				break;
			case 0x47: {
				// BINFLOAT (big-endian double)
				need(8);
				push(view.getFloat64(pos, false));
				pos += 8;
				break;
			}

			case 0x53: {
				// STRING: a quoted repr() of a Python 2 str
				const text = line();
				const quote = text[0];
				const body =
					(quote === "'" || quote === '"') && text.endsWith(quote)
						? text.slice(1, -1)
						: text;
				push(latin1Bytes(decodePythonEscapes(body)));
				break;
			}
			case 0x54: // BINSTRING (Python 2 str)
				push(take(i32()));
				break;
			case 0x55: // SHORT_BINSTRING (Python 2 str)
				push(take(u8()));
				break;
			case 0x56: // UNICODE (raw-unicode-escape text)
				push(decodePythonEscapes(line()));
				break;
			case 0x58: // BINUNICODE
				push(utf8.decode(take(u32())));
				break;
			case 0x8c: // SHORT_BINUNICODE
				push(utf8.decode(take(u8())));
				break;
			case 0x8d: // BINUNICODE8
				push(utf8.decode(take(u64())));
				break;
			case 0x42: // BINBYTES
				push(take(u32()));
				break;
			case 0x43: // SHORT_BINBYTES
				push(take(u8()));
				break;
			case 0x8e: // BINBYTES8
			case 0x96: // BYTEARRAY8
				push(take(u64()));
				break;

			case 0x29: // EMPTY_TUPLE
				push([]);
				break;
			case 0x74: // TUPLE
				push(popMark());
				break;
			case 0x85: // TUPLE1
				push([pop()]);
				break;
			case 0x86: {
				// TUPLE2
				const b = pop();
				const a = pop();
				push([a, b]);
				break;
			}
			case 0x87: {
				// TUPLE3
				const c = pop();
				const b = pop();
				const a = pop();
				push([a, b, c]);
				break;
			}

			case 0x5d: // EMPTY_LIST
				push([]);
				break;
			case 0x6c: // LIST
				push(popMark());
				break;
			case 0x61: {
				// APPEND
				const value = pop();
				const list = top();
				if (Array.isArray(list)) list.push(value);
				break;
			}
			case 0x65: {
				// APPENDS
				const items = popMark();
				const list = top();
				if (Array.isArray(list)) for (const item of items) list.push(item);
				break;
			}

			case 0x7d: // EMPTY_DICT
				push(new Map());
				break;
			case 0x64: {
				// DICT
				const dict = new Map();
				setPairs(dict, popMark());
				push(dict);
				break;
			}
			case 0x73: {
				// SETITEM
				const value = pop();
				const key = pop();
				const dict = top();
				if (dict instanceof Map) dict.set(key, value);
				break;
			}
			case 0x75: {
				// SETITEMS
				const items = popMark();
				setPairs(top(), items);
				break;
			}

			case 0x8f: // EMPTY_SET
				push([]);
				break;
			case 0x90: {
				// ADDITEMS
				const items = popMark();
				const set = top();
				if (Array.isArray(set)) for (const item of items) set.push(item);
				break;
			}
			case 0x91: // FROZENSET
				push(popMark());
				break;

			case 0x70: // PUT (text)
				memo.set(Number.parseInt(line(), 10), top());
				break;
			case 0x71: // BINPUT
				memo.set(u8(), top());
				break;
			case 0x72: // LONG_BINPUT
				memo.set(u32(), top());
				break;
			case 0x94: // MEMOIZE
				memo.set(memo.size, top());
				break;
			case 0x67: // GET (text)
				push(memoGet(Number.parseInt(line(), 10)));
				break;
			case 0x68: // BINGET
				push(memoGet(u8()));
				break;
			case 0x6a: // LONG_BINGET
				push(memoGet(u32()));
				break;

			case 0x63: {
				// GLOBAL
				const module = line();
				const name = line();
				push(new PickleGlobal(module, name));
				break;
			}
			case 0x93: {
				// STACK_GLOBAL
				const name = pop();
				const module = pop();
				push(new PickleGlobal(String(module), String(name)));
				break;
			}
			case 0x52: {
				// REDUCE
				const args = pop();
				const fn = pop();
				push(reduce(fn, args));
				break;
			}
			case 0x81: {
				// NEWOBJ
				pop();
				push(new PickleObject(pop()));
				break;
			}
			case 0x92: {
				// NEWOBJ_EX
				pop();
				pop();
				push(new PickleObject(pop()));
				break;
			}
			case 0x62: // BUILD: state is irrelevant for opaque objects
				pop();
				break;
			case 0x69: {
				// INST
				const module = line();
				const name = line();
				popMark();
				push(new PickleObject(new PickleGlobal(module, name)));
				break;
			}
			case 0x6f: {
				// OBJ
				const items = popMark();
				push(new PickleObject(items[0]));
				break;
			}

			default:
				// Persistent IDs, extension registry codes and out-of-band
				// buffers never appear in a data-only index. Reported as an
				// engine failure, not a bad file, so it reaches us.
				throw new Error(
					`The archive's file index uses a pickle feature this tool does not support yet (opcode 0x${op.toString(16)} at byte ${pos - 1}).`,
				);
		}
	}
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

export type RpaHeader = {
	version: string;
	indexOffset: number;
	key: number;
};

function parseHex(token: string | undefined): number {
	if (!token || !/^[0-9a-fA-F]+$/.test(token)) return Number.NaN;
	return Number.parseInt(token, 16);
}

function xorAll(tokens: string[]): number {
	let key = 0;
	for (const token of tokens) {
		const value = parseHex(token);
		if (Number.isNaN(value)) return Number.NaN;
		key = (key ^ value) >>> 0;
	}
	return key;
}

/**
 * Reads the header line.
 *
 * Key rules follow unrpa, which tracks the variants found in the wild:
 * RPA-3.0 XORs every token after the offset together into the key (official
 * archives have exactly one); RPA-3.2 skips one extra token before the key
 * tokens; ALT-1.0 puts the key first and masks it with a constant. RPA-2.0
 * has no key. Later `RPA-<n>.<m>` headers are read with the 3.0 rule.
 */
export function parseRpaHeader(bytes: Uint8Array): RpaHeader {
	const notRpa = new InputError(
		"UNSUPPORTED_INPUT",
		"This file is not a Ren'Py archive. A .rpa archive starts with an RPA-3.0 or RPA-2.0 header.",
	);

	const limit = Math.min(bytes.length, 512);
	let newline = -1;
	for (let i = 0; i < limit; i++) {
		if (bytes[i] === 0x0a) {
			newline = i;
			break;
		}
	}
	const headerLine = latin1String(
		bytes.subarray(0, newline === -1 ? limit : newline),
	).trim();
	const tokens = headerLine.split(/\s+/);
	const version = tokens[0] ?? "";

	if (version.startsWith("ZiX-")) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			`This archive uses the ${version} format, an obfuscated variant some games ship with a modified Ren'Py. It cannot be unpacked without that game's own loader.`,
		);
	}
	if (!/^(RPA-\d+\.\d+|ALT-1\.0)$/.test(version)) throw notRpa;
	if (newline === -1) {
		throw new InputError(
			"CORRUPT_INPUT",
			"The archive header is incomplete. The archive is probably damaged.",
		);
	}

	let indexOffset: number;
	let key: number;
	if (version === "ALT-1.0") {
		key = (xorAll([tokens[1] ?? ""]) ^ 0xdabe8df0) >>> 0;
		indexOffset = parseHex(tokens[2]);
	} else if (version === "RPA-2.0") {
		key = 0;
		indexOffset = parseHex(tokens[1]);
	} else if (version === "RPA-3.2") {
		key = xorAll(tokens.slice(3));
		indexOffset = parseHex(tokens[1]);
	} else {
		key = xorAll(tokens.slice(2));
		indexOffset = parseHex(tokens[1]);
	}

	if (Number.isNaN(indexOffset) || Number.isNaN(key)) {
		throw new InputError(
			"CORRUPT_INPUT",
			"The archive header is unreadable. The archive is probably damaged.",
		);
	}
	if (indexOffset <= newline || indexOffset >= bytes.length) {
		throw new InputError(
			"CORRUPT_INPUT",
			"The archive's file index lies past the end of the file. The archive was probably not fully downloaded.",
		);
	}

	return { version, indexOffset, key };
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

function isZlibHeader(cmf: number | undefined, flg: number | undefined) {
	if (cmf === undefined || flg === undefined) return false;
	return (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && (cmf * 256 + flg) % 31 === 0;
}

/**
 * Decompresses the index. Ren'Py writes `zlib.compress(...)`; raw DEFLATE is
 * accepted as a fallback for third-party packers. Anything after the stream
 * is ignored, as Python's `zlib.decompress` does.
 */
function inflateIndex(compressed: Uint8Array): Uint8Array {
	const attempts: Array<() => Uint8Array> = [];
	if (isZlibHeader(compressed[0], compressed[1])) {
		attempts.push(() => unzlibSync(compressed));
		attempts.push(() => inflateSync(compressed.subarray(2)));
	}
	attempts.push(() => inflateSync(compressed));

	for (const attempt of attempts) {
		try {
			const out = attempt();
			if (out.length > 0) return out;
		} catch {
			// try the next interpretation
		}
	}
	throw new InputError(
		"CORRUPT_INPUT",
		"The archive's file index could not be decompressed. The archive is probably damaged or was not fully downloaded.",
	);
}

export type RpaSegment = { offset: number; length: number; prefix: Uint8Array };

/** XORs the low 32 bits of a (possibly > 2^32) offset, as Python's `^` does. */
function unmask(value: number, key: number): number {
	if (key === 0) return value;
	const low = value % 2 ** 32;
	return value - low + ((low ^ key) >>> 0);
}

function toPrefix(value: unknown): Uint8Array {
	if (value instanceof Uint8Array) return value;
	if (typeof value === "string") return latin1Bytes(value);
	return new Uint8Array(0);
}

function toName(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value instanceof Uint8Array) return utf8.decode(value);
	return null;
}

/** Decodes the pickled index into per-file segment lists, already unmasked. */
export function readRpaIndex(
	bytes: Uint8Array,
	header: RpaHeader,
): Map<string, RpaSegment[]> {
	const raw = unpickle(inflateIndex(bytes.subarray(header.indexOffset)));
	if (!(raw instanceof Map)) throw malformedIndex();

	const index = new Map<string, RpaSegment[]>();
	for (const [rawName, rawSegments] of raw) {
		const name = toName(rawName);
		if (name === null || !Array.isArray(rawSegments)) continue;
		const segments: RpaSegment[] = [];
		for (const segment of rawSegments) {
			if (!Array.isArray(segment) || segment.length < 2) continue;
			const [offset, length, prefix] = segment;
			if (typeof offset !== "number" || typeof length !== "number") continue;
			segments.push({
				offset: unmask(offset, header.key),
				length: unmask(length, header.key),
				prefix: toPrefix(prefix),
			});
		}
		index.set(name, segments);
	}
	return index;
}

/** Strips drive roots and `..` so an archived path cannot escape the ZIP. */
function cleanPath(name: string): string {
	return name
		.replace(/\\/g, "/")
		.split("/")
		.filter((part) => part !== "" && part !== "." && part !== "..")
		.join("/");
}

/**
 * Assembles one file. As in unrpa and Ren'Py's SubFile, the segment length
 * counts the prefix bytes too, so only `length - prefix.length` bytes come
 * from the archive body.
 */
function readEntry(
	bytes: Uint8Array,
	segments: RpaSegment[],
): Uint8Array | null {
	const parts: Uint8Array[] = [];
	for (const { offset, length, prefix } of segments) {
		const bodyLength = length - prefix.length;
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			bodyLength < 0 ||
			offset + bodyLength > bytes.length
		) {
			return null;
		}
		if (prefix.length > 0) parts.push(prefix);
		parts.push(bytes.subarray(offset, offset + bodyLength));
	}
	if (parts.length === 1) return parts[0] ?? null;
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const joined = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		joined.set(part, at);
		at += part.length;
	}
	return joined;
}

/**
 * Extracts every file in a Ren'Py (.rpa) archive into a ZIP.
 */
export function extractRpaToZip(
	input: ArrayBuffer,
	onProgress?: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): ArrayBuffer {
	const bytes = new Uint8Array(input);

	onProgress?.(0.1, "HEADER");
	const header = parseRpaHeader(bytes);

	onProgress?.(0.2, "INDEX");
	const index = readRpaIndex(bytes, header);
	if (index.size === 0) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This Ren'Py archive contains no files to extract.",
		);
	}

	onProgress?.(0.35, "UNPACK");
	const entries: Zippable = {};
	let extracted = 0;
	let skipped = 0;
	let i = 0;
	for (const [name, segments] of index) {
		i++;
		const path = cleanPath(name);
		const data =
			path && segments.length > 0 ? readEntry(bytes, segments) : null;
		if (!data) {
			skipped++;
			continue;
		}
		entries[path] = [data, { level: isPrecompressed(path) ? 0 : 6 }];
		extracted++;
		if (i % 50 === 0) onProgress?.(0.35 + (i / index.size) * 0.5, "UNPACK");
	}

	if (extracted === 0) {
		throw new InputError(
			"CORRUPT_INPUT",
			"None of the files listed in this archive could be read. The archive is probably damaged or was not fully downloaded.",
		);
	}
	if (skipped > 0) {
		onNotice?.(
			`${skipped} of ${index.size} files in this archive point past the end of the file and were left out. The archive may be incomplete.`,
		);
	}

	onProgress?.(0.9, "COMPRESS");
	const zipped = zipSync(entries);
	onProgress?.(1.0, "COMPLETE");

	// zipSync allocates exactly the archive, so its buffer can be handed back
	// without another full-size copy.
	return zipped.byteOffset === 0 &&
		zipped.byteLength === zipped.buffer.byteLength
		? (zipped.buffer as ArrayBuffer)
		: zipped.slice().buffer;
}
