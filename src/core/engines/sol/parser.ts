import { InputError } from "@/core/pipeline/input-error";

/**
 * Adobe Flash Local Shared Object (.sol) Parser & JSON Converter.
 *
 * .sol files ("Flash cookies" / game saves) store client-side persistent data
 * for Adobe Flash games and applications in serialized Action Message Format
 * (AMF0 or AMF3). Flash preservation projects (Flashpoint Archive, Ruffle,
 * Newgrounds) and gamers frequently need to inspect, edit, or recover game
 * save files from .sol containers.
 *
 * File structure (all integers big-endian):
 * - 0x00 - 0x01: Magic marker 0x00 0xBF
 * - 0x02 - 0x05: Length of the rest of the file (file size - 6)
 * - 0x06 - 0x09: Magic tag "TCSO"
 * - 0x0A - 0x0F: 0x00 0x04 0x00 0x00 0x00 0x00 (six bytes, not four)
 * - 0x10 - 0x11: SharedObject name length, then the UTF-8 name
 * - 4 bytes:     0x00 0x00 0x00 then the AMF version: 0 (AMF0) or 3 (AMF3)
 * - Body: one entry per saved variable until EOF, each a name, a value, and
 *   a trailing 0x00 byte. AMF0 names are u16-length strings; AMF3 names are
 *   AMF3 strings (U29 length, which may reference an earlier string).
 *
 * The previous parser skipped four bytes after "TCSO" instead of six, so it
 * read the name length from padding (always 0), then read the real name as
 * the first key's length and gave up, emitting `{}` for every real file.
 */

export interface SolFile {
	name: string;
	/** 0 for AMF0 bodies, 3 for AMF3 (ActionScript 3 SharedObjects). */
	amfVersion: 0 | 3;
	data: Record<string, unknown>;
	/**
	 * Set when the body stopped decoding partway. Everything before that point
	 * is in `data`; `undecodedBytes` were left over.
	 */
	truncated?: { undecodedBytes: number; reason: string };
}

const NAME_LENGTH_OFFSET = 0x10;

class AmfError extends Error {}

function notSol(): InputError {
	return new InputError(
		"UNSUPPORTED_INPUT",
		"This file is not a Flash Local Shared Object (.sol). Flash save files start with the bytes 00 BF and carry a TCSO tag, and this one does not.",
	);
}

/** Bounds-checked big-endian reader over the file. */
class Reader {
	readonly view: DataView;
	readonly utf8 = new TextDecoder("utf-8");
	pos: number;

	constructor(
		readonly bytes: Uint8Array,
		pos = 0,
	) {
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.pos = pos;
	}

	get remaining(): number {
		return this.bytes.length - this.pos;
	}

	need(n: number): void {
		if (this.pos + n > this.bytes.length) {
			throw new AmfError("the file ends in the middle of a value");
		}
	}

	u8(): number {
		this.need(1);
		return this.view.getUint8(this.pos++);
	}

	u16(): number {
		this.need(2);
		const v = this.view.getUint16(this.pos, false);
		this.pos += 2;
		return v;
	}

	s16(): number {
		this.need(2);
		const v = this.view.getInt16(this.pos, false);
		this.pos += 2;
		return v;
	}

	u32(): number {
		this.need(4);
		const v = this.view.getUint32(this.pos, false);
		this.pos += 4;
		return v;
	}

	f64(): number {
		this.need(8);
		const v = this.view.getFloat64(this.pos, false);
		this.pos += 8;
		return v;
	}

	raw(n: number): Uint8Array {
		this.need(n);
		const out = this.bytes.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}

	utf(n: number): string {
		return this.utf8.decode(this.raw(n));
	}
}

function dateString(millis: number): string | null {
	return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

function base64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(s);
}

const CIRCULAR = "[Circular reference]";

/**
 * AMF0 decoder. Objects, ECMA arrays, strict arrays and typed objects join the
 * reference table as they are opened, so a 0x07 reference can point back to
 * one. A reference to an object still being decoded is a cycle, which JSON
 * cannot represent, so it becomes a marker string.
 */
class Amf0Decoder {
	private readonly refs: unknown[] = [];
	private readonly open = new Set<unknown>();
	private amf3: Amf3Decoder | null = null;

	constructor(private readonly r: Reader) {}

	value(): unknown {
		const r = this.r;
		const marker = r.u8();
		switch (marker) {
			case 0x00:
				return r.f64();
			case 0x01:
				return r.u8() !== 0;
			case 0x02:
				return r.utf(r.u16());
			case 0x03:
				return this.properties({});
			case 0x05:
			case 0x06:
				return null;
			case 0x07: {
				const target = this.refs[r.u16()];
				if (target === undefined) {
					throw new AmfError("a reference points to an unknown object");
				}
				return this.open.has(target) ? CIRCULAR : target;
			}
			case 0x08:
				r.u32(); // associative count; the end marker is authoritative
				return this.properties({});
			case 0x0a: {
				const count = r.u32();
				const arr: unknown[] = [];
				this.refs.push(arr);
				this.open.add(arr);
				for (let i = 0; i < count; i++) arr.push(this.value());
				this.open.delete(arr);
				return arr;
			}
			case 0x0b: {
				const millis = r.f64();
				r.s16(); // time zone, unused by Flash Player
				return dateString(millis);
			}
			case 0x0c:
			case 0x0f:
				return r.utf(r.u32());
			case 0x0d:
				return null;
			case 0x10:
				r.utf(r.u16()); // class name
				return this.properties({});
			case 0x11:
				this.amf3 ??= new Amf3Decoder(r);
				return this.amf3.value();
			default:
				throw new AmfError(
					`unknown AMF0 type marker 0x${marker.toString(16).padStart(2, "0")}`,
				);
		}
	}

	/** Name/value pairs up to the empty name followed by the 0x09 end marker. */
	private properties(obj: Record<string, unknown>): Record<string, unknown> {
		const r = this.r;
		this.refs.push(obj);
		this.open.add(obj);
		for (;;) {
			const name = r.utf(r.u16());
			if (name === "" && r.bytes[r.pos] === 0x09) {
				r.pos++;
				break;
			}
			obj[name] = this.value();
		}
		this.open.delete(obj);
		return obj;
	}
}

interface Amf3Traits {
	className: string;
	sealed: string[];
	dynamic: boolean;
	externalizable: boolean;
}

/**
 * AMF3 decoder. Keeps the three AMF3 reference tables (strings, objects,
 * traits) for the whole body, because a .sol file shares them across every
 * saved variable, including the variable names themselves.
 */
class Amf3Decoder {
	private readonly strings: string[] = [];
	private readonly objects: unknown[] = [];
	private readonly traits: Amf3Traits[] = [];
	private readonly open = new Set<unknown>();

	constructor(private readonly r: Reader) {}

	/** Variable-length unsigned 29-bit integer. */
	u29(): number {
		let result = 0;
		for (let i = 0; i < 3; i++) {
			const b = this.r.u8();
			if ((b & 0x80) === 0) return result * 128 + b;
			result = result * 128 + (b & 0x7f);
		}
		return result * 256 + this.r.u8();
	}

	string(): string {
		const ref = this.u29();
		if ((ref & 1) === 0) {
			const s = this.strings[ref >> 1];
			if (s === undefined) {
				throw new AmfError("a string reference points to an unknown string");
			}
			return s;
		}
		const s = this.r.utf(ref >> 1);
		if (s !== "") this.strings.push(s);
		return s;
	}

	private objectRef(ref: number): unknown {
		const target = this.objects[ref >> 1];
		if (target === undefined) {
			throw new AmfError("a reference points to an unknown object");
		}
		return this.open.has(target) ? CIRCULAR : target;
	}

	value(): unknown {
		const r = this.r;
		const marker = r.u8();
		switch (marker) {
			case 0x00:
			case 0x01:
				return null;
			case 0x02:
				return false;
			case 0x03:
				return true;
			case 0x04: {
				const n = this.u29();
				return n >= 0x10000000 ? n - 0x20000000 : n;
			}
			case 0x05:
				return r.f64();
			case 0x06:
				return this.string();
			case 0x07:
			case 0x0b: {
				const ref = this.u29();
				if ((ref & 1) === 0) return this.objectRef(ref);
				const xml = r.utf(ref >> 1);
				this.objects.push(xml);
				return xml;
			}
			case 0x08: {
				const ref = this.u29();
				if ((ref & 1) === 0) return this.objectRef(ref);
				const date = dateString(r.f64());
				this.objects.push(date);
				return date;
			}
			case 0x09:
				return this.array();
			case 0x0a:
				return this.object();
			case 0x0c: {
				const ref = this.u29();
				if ((ref & 1) === 0) return this.objectRef(ref);
				const encoded = base64(r.raw(ref >> 1));
				this.objects.push(encoded);
				return encoded;
			}
			case 0x0d:
			case 0x0e:
			case 0x0f:
			case 0x10:
				return this.vector(marker);
			case 0x11:
				return this.dictionary();
			default:
				throw new AmfError(
					`unknown AMF3 type marker 0x${marker.toString(16).padStart(2, "0")}`,
				);
		}
	}

	private array(): unknown {
		const ref = this.u29();
		if ((ref & 1) === 0) return this.objectRef(ref);
		const dense: unknown[] = [];
		const assoc: Record<string, unknown> = {};
		const index = this.objects.length;
		this.objects.push(dense);
		this.open.add(dense);
		let hasAssoc = false;
		for (;;) {
			const key = this.string();
			if (key === "") break;
			assoc[key] = this.value();
			hasAssoc = true;
		}
		const count = ref >> 1;
		for (let i = 0; i < count; i++) dense.push(this.value());
		this.open.delete(dense);
		if (!hasAssoc) return dense;
		// A mixed array has no JSON equivalent; keep both halves by index.
		const merged: Record<string, unknown> = {};
		dense.forEach((v, i) => {
			merged[String(i)] = v;
		});
		Object.assign(merged, assoc);
		this.objects[index] = merged;
		return merged;
	}

	private object(): unknown {
		const ref = this.u29();
		if ((ref & 1) === 0) return this.objectRef(ref);

		let traits: Amf3Traits;
		if ((ref & 2) === 0) {
			const known = this.traits[ref >> 2];
			if (!known) {
				throw new AmfError("a traits reference points to unknown traits");
			}
			traits = known;
		} else if ((ref & 4) !== 0) {
			traits = {
				className: this.string(),
				sealed: [],
				dynamic: false,
				externalizable: true,
			};
			this.traits.push(traits);
		} else {
			const className = this.string();
			const sealed: string[] = [];
			for (let i = 0; i < ref >> 4; i++) sealed.push(this.string());
			traits = {
				className,
				sealed,
				dynamic: (ref & 8) !== 0,
				externalizable: false,
			};
			this.traits.push(traits);
		}

		if (traits.externalizable) {
			// Flex collections wrap a plain AMF3 value; other externalizable
			// classes use a private binary layout that cannot be decoded.
			if (
				traits.className === "flex.messaging.io.ArrayCollection" ||
				traits.className === "flex.messaging.io.ObjectProxy"
			) {
				const index = this.objects.length;
				this.objects.push(null);
				const inner = this.value();
				this.objects[index] = inner;
				return inner;
			}
			throw new AmfError(
				`the externalizable class "${traits.className}" uses a private format`,
			);
		}

		const obj: Record<string, unknown> = {};
		this.objects.push(obj);
		this.open.add(obj);
		for (const name of traits.sealed) obj[name] = this.value();
		if (traits.dynamic) {
			for (;;) {
				const key = this.string();
				if (key === "") break;
				obj[key] = this.value();
			}
		}
		this.open.delete(obj);
		return obj;
	}

	private vector(marker: number): unknown {
		const ref = this.u29();
		if ((ref & 1) === 0) return this.objectRef(ref);
		const count = ref >> 1;
		this.r.u8(); // fixed-length flag
		const out: unknown[] = [];
		this.objects.push(out);
		this.open.add(out);
		if (marker === 0x10) this.string(); // element class name
		for (let i = 0; i < count; i++) {
			if (marker === 0x0d) out.push(this.r.view.getInt32(this.advance(4)));
			else if (marker === 0x0e)
				out.push(this.r.view.getUint32(this.advance(4)));
			else if (marker === 0x0f) out.push(this.r.f64());
			else out.push(this.value());
		}
		this.open.delete(out);
		return out;
	}

	private advance(n: number): number {
		this.r.need(n);
		const at = this.r.pos;
		this.r.pos += n;
		return at;
	}

	private dictionary(): unknown {
		const ref = this.u29();
		if ((ref & 1) === 0) return this.objectRef(ref);
		this.r.u8(); // weak-keys flag
		const out: Record<string, unknown> = {};
		this.objects.push(out);
		this.open.add(out);
		for (let i = 0; i < ref >> 1; i++) {
			const key = this.value();
			const k = typeof key === "string" ? key : JSON.stringify(key);
			out[k ?? "null"] = this.value();
		}
		this.open.delete(out);
		return out;
	}
}

export function parseSol(fileBytes: Uint8Array): SolFile {
	if (fileBytes.length < 2 || fileBytes[0] !== 0x00 || fileBytes[1] !== 0xbf) {
		throw notSol();
	}
	if (fileBytes.length < 10) {
		throw new InputError(
			"CORRUPT_INPUT",
			"This Flash save file is truncated. Its header is incomplete.",
		);
	}
	const tag = String.fromCharCode(...fileBytes.subarray(6, 10));
	if (tag !== "TCSO") throw notSol();

	const r = new Reader(fileBytes, NAME_LENGTH_OFFSET);
	let name: string;
	let amfVersion: 0 | 3;
	try {
		name = r.utf(r.u16());
		r.raw(3);
		amfVersion = r.u8() === 3 ? 3 : 0;
	} catch {
		throw new InputError(
			"CORRUPT_INPUT",
			"This Flash save file is truncated. It ends before the end of its header.",
		);
	}

	const data: Record<string, unknown> = {};
	const amf0 = amfVersion === 0 ? new Amf0Decoder(r) : null;
	const amf3 = amfVersion === 3 ? new Amf3Decoder(r) : null;
	let truncated: SolFile["truncated"];

	while (r.remaining > 0) {
		const entryStart = r.pos;
		try {
			const key = amf3 ? amf3.string() : r.utf(r.u16());
			const value = amf3 ? amf3.value() : amf0?.value();
			data[key] = value;
			// Every top-level entry ends with one 0x00 byte.
			if (r.remaining > 0 && r.bytes[r.pos] === 0x00) r.pos++;
		} catch (error) {
			if (!(error instanceof AmfError)) throw error;
			truncated = {
				undecodedBytes: fileBytes.length - entryStart,
				reason: error.message,
			};
			break;
		}
	}

	if (truncated && Object.keys(data).length === 0) {
		throw new InputError(
			"CORRUPT_INPUT",
			`This Flash save file is damaged and none of its values could be read (${truncated.reason}).`,
		);
	}

	return truncated
		? { name, amfVersion, data, truncated }
		: { name, amfVersion, data };
}

export function convertSolToJson(
	input: ArrayBuffer,
	pretty = true,
	onProgress?: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): ArrayBuffer {
	onProgress?.(0.2, "Parsing Flash .sol AMF structures...");
	const sol = parseSol(new Uint8Array(input));
	const count = Object.keys(sol.data).length;

	if (count === 0) {
		onNotice?.(
			`This Flash save file ("${sol.name}") holds no saved values, so the JSON is an empty object.`,
		);
	} else if (sol.truncated) {
		onNotice?.(
			`Recovered ${count} saved values. The last ${sol.truncated.undecodedBytes} bytes of the file could not be decoded (${sol.truncated.reason}) and are not in the JSON.`,
		);
	}

	onProgress?.(0.7, `Formatting ${count} saved variables to JSON...`);
	const json = pretty
		? JSON.stringify(sol.data, null, 2)
		: JSON.stringify(sol.data);

	onProgress?.(1.0, "Complete");
	return new TextEncoder().encode(json).buffer as ArrayBuffer;
}
