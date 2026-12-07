import * as fflate from "fflate";
import { InputError } from "@/core/pipeline/input-error";

type Position = [number, number];
type Geometry =
	| { type: "Point"; coordinates: Position }
	| { type: "MultiPoint"; coordinates: Position[] }
	| { type: "LineString"; coordinates: Position[] }
	| { type: "MultiLineString"; coordinates: Position[][] }
	| { type: "Polygon"; coordinates: Position[][] }
	| { type: "MultiPolygon"; coordinates: Position[][][] };

export interface DbfTable {
	fields: string[];
	rows: Array<Record<string, string | number | boolean | null>>;
}

function dv(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readShp(bytes: Uint8Array): Geometry[] {
	const v = dv(bytes);
	if (bytes.length < 100 || v.getInt32(0, false) !== 9994) {
		throw new InputError(
			"CORRUPT_INPUT",
			bytes.length < 100
				? "The .shp file in this ZIP is truncated. Its 100-byte header is incomplete."
				: "The .shp file in this ZIP is damaged. It does not start with the Shapefile file code 9994.",
		);
	}
	const geometries: Geometry[] = [];
	let off = 100;
	while (off + 8 <= bytes.length) {
		const contentLen = v.getInt32(off + 4, false) * 2;
		if (contentLen < 4 || off + 8 + contentLen > bytes.length) break;
		const base = off + 8;
		const shapeType = v.getInt32(base, true);
		const getPt = (at: number): Position => [
			v.getFloat64(at, true),
			v.getFloat64(at + 8, true),
		];
		if (shapeType === 1 || shapeType === 11 || shapeType === 21) {
			geometries.push({ type: "Point", coordinates: getPt(base + 4) });
		} else if (shapeType === 8 || shapeType === 18 || shapeType === 28) {
			const n = v.getInt32(base + 36, true);
			const pts: Position[] = [];
			for (let i = 0; i < n && base + 40 + i * 16 + 16 <= bytes.length; i++) {
				pts.push(getPt(base + 40 + i * 16));
			}
			geometries.push({ type: "MultiPoint", coordinates: pts });
		} else if (
			shapeType === 3 ||
			shapeType === 5 ||
			shapeType === 13 ||
			shapeType === 15 ||
			shapeType === 23 ||
			shapeType === 25
		) {
			const numParts = v.getInt32(base + 36, true);
			const numPoints = v.getInt32(base + 40, true);
			const parts: number[] = [];
			for (let i = 0; i < numParts; i++)
				parts.push(v.getInt32(base + 44 + i * 4, true));
			const pts: Position[] = [];
			const ptsBase = base + 44 + numParts * 4;
			for (
				let i = 0;
				i < numPoints && ptsBase + i * 16 + 16 <= bytes.length;
				i++
			) {
				pts.push(getPt(ptsBase + i * 16));
			}
			const rings: Position[][] = parts.map((start, i) => {
				const end =
					i + 1 < parts.length ? (parts[i + 1] ?? numPoints) : numPoints;
				return pts.slice(start, end);
			});
			if (shapeType === 3 || shapeType === 13 || shapeType === 23) {
				geometries.push(
					rings.length === 1 && rings[0]
						? { type: "LineString", coordinates: rings[0] }
						: { type: "MultiLineString", coordinates: rings },
				);
			} else {
				geometries.push({ type: "Polygon", coordinates: rings });
			}
		}
		// Null (0) and exotic types (31 MultiPatch…) carry no convertible geometry: skip.
		off += 8 + contentLen;
	}
	return geometries;
}

export function readDbf(bytes: Uint8Array): DbfTable {
	const v = dv(bytes);
	if (bytes.length < 33) throw new Error("Truncated .dbf header.");
	const numRecords = v.getUint32(4, true);
	const headerLen = v.getUint16(8, true);
	const recordLen = v.getUint16(10, true);
	if (headerLen < 33 || recordLen < 1)
		throw new Error("Corrupt .dbf header lengths.");

	const fields: Array<{
		name: string;
		type: string;
		len: number;
		dec: number;
	}> = [];
	let off = 32;
	while (off + 32 <= bytes.length && off < headerLen - 1) {
		if (bytes[off] === 0x0d) break;
		const rawName = new TextDecoder("ascii").decode(
			bytes.subarray(off, off + 11),
		);
		const name = rawName.split("\0")[0]?.trim() || `FIELD${fields.length + 1}`;
		fields.push({
			name,
			type: String.fromCharCode(bytes[off + 11] ?? 67),
			len: bytes[off + 16] ?? 0,
			dec: bytes[off + 17] ?? 0,
		});
		off += 32;
	}

	const rows: DbfTable["rows"] = [];
	let at = headerLen;
	for (
		let r = 0;
		r < numRecords && at + recordLen <= bytes.length;
		r++, at += recordLen
	) {
		if (bytes[at] === 0x2a) continue; // deleted flag '*'
		const row: Record<string, string | number | boolean | null> = {};
		let fOff = at + 1;
		for (const f of fields) {
			const raw = new TextDecoder("windows-1252").decode(
				bytes.subarray(fOff, fOff + f.len),
			);
			fOff += f.len;
			const t = raw.trim();
			if (t === "") {
				row[f.name] = null;
			} else if (f.type === "N" || f.type === "F") {
				const n = Number(t);
				row[f.name] = Number.isFinite(n) ? n : t;
			} else if (f.type === "D" && /^\d{8}$/.test(t)) {
				row[f.name] = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
			} else if (f.type === "L") {
				row[f.name] = /^[YTyt1]/.test(t);
			} else {
				row[f.name] = t;
			}
		}
		rows.push(row);
	}
	return { fields: fields.map((f) => f.name), rows };
}

interface ZipMember {
	name: string;
	compression: number;
}

/**
 * Lists a ZIP's members from its central directory without inflating any.
 * Throws `UNSUPPORTED_INPUT` for something that is not a ZIP at all and
 * `CORRUPT_INPUT` for a ZIP whose directory is damaged.
 */
function listZip(bytes: Uint8Array): ZipMember[] {
	const members: ZipMember[] = [];
	try {
		fflate.unzipSync(bytes, {
			filter: (file) => {
				members.push({ name: file.name, compression: file.compression });
				return false;
			},
		});
	} catch {
		const looksLikeZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
		throw looksLikeZip
			? new InputError(
					"CORRUPT_INPUT",
					"This ZIP archive is damaged or incomplete and could not be opened.",
				)
			: new InputError(
					"UNSUPPORTED_INPUT",
					"This file is not a ZIP archive. The tool expects a ZIP holding a Shapefile set: a .shp file (geometry), ideally with its .dbf file (attributes).",
				);
	}
	return members;
}

function baseName(path: string): string {
	const file = path.slice(path.lastIndexOf("/") + 1);
	const dot = file.lastIndexOf(".");
	return (dot >= 0 ? file.slice(0, dot) : file).toLowerCase();
}

/**
 * The first real member with this extension, preferring one whose base name
 * matches (so a ZIP of several layers pairs each .shp with its own .dbf).
 * macOS resource forks (`__MACOSX/`, `._name.shp`) are never Shapefiles.
 */
function findMember(
	members: ZipMember[],
	ext: string,
	preferBase?: string,
): ZipMember | undefined {
	const candidates = members.filter((m) => {
		const lower = m.name.toLowerCase();
		const file = lower.slice(lower.lastIndexOf("/") + 1);
		return (
			lower.endsWith(ext) &&
			!lower.includes("__macosx") &&
			!file.startsWith("._")
		);
	});
	return (
		(preferBase !== undefined
			? candidates.find((m) => baseName(m.name) === preferBase)
			: undefined) ?? candidates[0]
	);
}

/**
 * Converts a zipped Shapefile set (`.shp` + `.dbf`) into RFC 7946 GeoJSON.
 *
 * ESRI Shapefiles are never one file: geometry lives in `.shp`, attributes
 * in dBase-III `.dbf`, joined by record order. The tool takes the set as a
 * ZIP (the way every GIS hands them around), parses both sides with no
 * native deps, and emits a FeatureCollection. Coordinates pass through
 * untouched — `.prj` reprojection is out of scope, so output is correct
 * when the source is already lon/lat (the overwhelmingly common case for
 * shared extracts), stated plainly on the tool page.
 */
export function convertShpZipToGeoJson(
	input: ArrayBuffer | Uint8Array,
	onProgress?: (ratio: number, phase: string) => void,
): ArrayBuffer {
	onProgress?.(0.1, "UNPACK");
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);

	// Read only the central directory first. A 70 MB game archive offered by
	// mistake is rejected here, before a single member is inflated.
	const listing = listZip(bytes);
	const shpEntry = findMember(listing, ".shp");
	if (!shpEntry) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This ZIP archive does not contain a Shapefile. The tool expects a ZIP holding a .shp file (geometry), ideally with the .dbf file of the same name (attributes).",
		);
	}
	const dbfEntry = findMember(listing, ".dbf", baseName(shpEntry.name));
	const wanted = new Set([shpEntry.name, dbfEntry?.name]);
	for (const entry of [shpEntry, dbfEntry]) {
		if (entry && entry.compression !== 0 && entry.compression !== 8) {
			throw new InputError(
				"UNSUPPORTED_INPUT",
				`${entry.name} is packed with a ZIP compression method (${entry.compression}) that browsers cannot unpack. Re-create the ZIP with standard Deflate compression and try again.`,
			);
		}
	}
	let unzipped: Record<string, Uint8Array>;
	try {
		unzipped = fflate.unzipSync(bytes, {
			filter: (file) => wanted.has(file.name),
		});
	} catch {
		throw new InputError(
			"CORRUPT_INPUT",
			"This ZIP archive is damaged. Its Shapefile members could not be unpacked.",
		);
	}

	onProgress?.(0.3, "READ GEOMETRY");
	const geometries = readShp(unzipped[shpEntry.name] ?? new Uint8Array());
	if (geometries.length === 0) {
		throw new Error(
			"No convertible geometry decoded (null or unsupported shape types).",
		);
	}

	onProgress?.(0.55, "READ ATTRIBUTES");
	let properties: Array<Record<string, string | number | boolean | null>> = [];
	const dbf = dbfEntry ? unzipped[dbfEntry.name] : undefined;
	try {
		properties = dbf ? readDbf(dbf).rows : [];
	} catch {
		properties = [];
	}

	onProgress?.(0.75, "JOIN");
	const count = Math.min(
		geometries.length,
		properties.length || geometries.length,
	);
	const features = geometries.slice(0, count).map((geometry, i) => ({
		type: "Feature",
		geometry,
		properties: properties[i] ?? {},
	}));

	const geojson = {
		type: "FeatureCollection",
		meta: {
			features: features.length,
			withAttributes: properties.length > 0,
			note: "Coordinates pass through unprojected (.prj not applied); correct for lon/lat sources.",
		},
		features,
	};
	onProgress?.(1.0, "COMPLETE");
	return new TextEncoder().encode(`${JSON.stringify(geojson)}\n`)
		.buffer as ArrayBuffer;
}
