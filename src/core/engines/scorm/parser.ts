import { unzipSync, zipSync } from "fflate";
import { InputError } from "@/core/pipeline/input-error";

export type ScormMetadata = {
	title: string;
	identifier: string;
	mediaCount: number;
};

/**
 * Extracts course title and metadata from SCORM imsmanifest.xml.
 */
function parseManifest(xmlText: string): { title: string; id: string } {
	let title = "SCORM Course Assets";
	let id = "scorm-package";

	const titleMatch =
		xmlText.match(/<title[^>]*>([^<]+)<\/title>/i) ||
		xmlText.match(/<string[^>]*>([^<]+)<\/string>/i);
	if (titleMatch?.[1]) {
		title = titleMatch[1].trim();
	}

	const idMatch = xmlText.match(/identifier="([^"]+)"/i);
	if (idMatch?.[1]) {
		id = idMatch[1].trim();
	}

	return { title, id };
}

const MEDIA_EXTS = new Set([
	"mp4",
	"webm",
	"mov",
	"m4v",
	"mp3",
	"wav",
	"m4a",
	"ogg",
	"aac",
	"png",
	"jpg",
	"jpeg",
	"webp",
	"svg",
	"gif",
	"pdf",
	"vtt",
	"srt",
]);

function extensionOf(path: string): string {
	const file = path.slice(path.lastIndexOf("/") + 1);
	const dot = file.lastIndexOf(".");
	return dot === -1 ? "" : file.slice(dot + 1).toLowerCase();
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
		unzipSync(bytes, {
			filter: (file) => {
				if (!file.name.endsWith("/")) {
					members.push({ name: file.name, compression: file.compression });
				}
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
					"This file is not a ZIP archive. SCORM and e-learning course packages are ZIP files that contain an imsmanifest.xml file.",
				);
	}
	return members;
}

/**
 * Unpacks SCORM / Articulate / Captivate course package and isolates
 * all videos, audio voiceovers, PDFs, and artwork into a structured ZIP.
 */
export function extractScormToZip(
	input: ArrayBuffer,
	onProgress?: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): ArrayBuffer {
	onProgress?.(0.1, "UNZIP");
	const bytes = new Uint8Array(input);

	// Read only the central directory first, so an unrelated 70 MB archive is
	// turned away before a single member is inflated.
	const listing = listZip(bytes);
	const fileNames = listing.map((m) => m.name);
	if (fileNames.length === 0) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This ZIP archive is empty. The tool expects a SCORM or e-learning course package.",
		);
	}

	// Verify SCORM or e-learning signature
	const manifestKey = fileNames.find((k) =>
		k.toLowerCase().endsWith("imsmanifest.xml"),
	);
	const hasStoryline = fileNames.some(
		(k) => k.includes("story_content") || k.includes("scormcontent"),
	);
	// Captivate's HTML5 output keeps assets in top-level `ar/` (audio) and
	// `dr/` (images) folders. Match whole path segments: a substring test
	// accepted any archive with a folder like `sidebar/` or `calendar/`.
	const hasCaptivate = fileNames.some((k) => /(^|\/)(dr|ar)\//.test(k));

	if (!manifestKey && !hasStoryline && !hasCaptivate) {
		throw new InputError(
			"UNSUPPORTED_INPUT",
			"This ZIP is not a SCORM or e-learning course package. The tool expects a course export with an imsmanifest.xml file (SCORM 1.2 or 2004), or the story_content or scormcontent folders that Articulate Storyline and Rise produce.",
		);
	}

	// Inflate only what is used: the manifest and media members. Members
	// packed with a method other than Stored or Deflate cannot be inflated
	// in the browser, so they are counted and reported rather than thrown on.
	const unreadable: string[] = [];
	const wanted = new Set<string>();
	for (const member of listing) {
		const isManifest = member.name === manifestKey;
		if (!isManifest && !MEDIA_EXTS.has(extensionOf(member.name))) continue;
		if (member.compression !== 0 && member.compression !== 8) {
			unreadable.push(member.name);
			continue;
		}
		wanted.add(member.name);
	}

	let entries: Record<string, Uint8Array>;
	try {
		entries = unzipSync(bytes, { filter: (file) => wanted.has(file.name) });
	} catch {
		throw new InputError(
			"CORRUPT_INPUT",
			"This course package ZIP is damaged. Some of its files could not be unpacked.",
		);
	}

	onProgress?.(0.3, "PARSE_MANIFEST");

	let courseTitle = "SCORM Course Assets";
	let courseId = "scorm-package";

	if (manifestKey) {
		const manifestBytes = entries[manifestKey];
		if (manifestBytes) {
			const xmlStr = new TextDecoder().decode(manifestBytes);
			const meta = parseManifest(xmlStr);
			courseTitle = meta.title;
			courseId = meta.id;
		}
	}

	onProgress?.(0.5, "COLLECT_MEDIA");

	const zipOutput: Record<string, Uint8Array> = {};
	let videoCount = 0;
	let audioCount = 0;
	let imageCount = 0;
	let docCount = 0;

	// Used to prevent filename collision in flat categorized directories
	const seenNames = new Set<string>();

	for (const path of Object.keys(entries)) {
		const ext = extensionOf(path);
		if (!MEDIA_EXTS.has(ext)) continue;

		const fileData = entries[path];
		if (!fileData || fileData.length === 0) continue;

		// Extract raw filename
		const slashIdx = path.lastIndexOf("/");
		const rawBaseName = slashIdx !== -1 ? path.slice(slashIdx + 1) : path;

		// Disregard tiny UI icons/sprites (< 1.5 KB) that are part of player chrome
		if (
			fileData.length < 1500 &&
			(ext === "png" || ext === "gif" || ext === "svg") &&
			(rawBaseName.startsWith("icon") ||
				rawBaseName.startsWith("btn_") ||
				rawBaseName.startsWith("player_"))
		) {
			continue;
		}

		let categoryDir = "other";
		if (["mp4", "webm", "mov", "m4v"].includes(ext)) {
			categoryDir = "videos";
			videoCount++;
		} else if (["mp3", "wav", "m4a", "ogg", "aac"].includes(ext)) {
			categoryDir = "audio";
			audioCount++;
		} else if (["png", "jpg", "jpeg", "webp", "svg", "gif"].includes(ext)) {
			categoryDir = "images";
			imageCount++;
		} else if (["pdf", "vtt", "srt"].includes(ext)) {
			categoryDir = "documents";
			docCount++;
		}

		let targetName = `${categoryDir}/${rawBaseName}`;
		let counter = 1;
		while (seenNames.has(targetName)) {
			const nameWithoutExt = rawBaseName.slice(0, rawBaseName.lastIndexOf("."));
			targetName = `${categoryDir}/${nameWithoutExt}_${counter++}.${ext}`;
		}
		seenNames.add(targetName);
		zipOutput[targetName] = fileData;
	}

	if (unreadable.length > 0) {
		onNotice?.(
			`${unreadable.length} media files in this package use a ZIP compression method browsers cannot unpack and were left out.`,
		);
	}

	const totalMedia = videoCount + audioCount + imageCount + docCount;
	if (totalMedia === 0) {
		throw new Error(
			"extractScorm: No media assets (video, audio, images, or documents) discovered in course package",
		);
	}

	// Create human-readable summary
	const summaryMd = [
		`# ${courseTitle}`,
		"",
		`- **Package ID:** \`${courseId}\``,
		`- **Extracted Videos:** ${videoCount}`,
		`- **Extracted Audio Clips:** ${audioCount}`,
		`- **Extracted Artwork & Images:** ${imageCount}`,
		`- **Extracted Documents & Subtitles:** ${docCount}`,
		"",
		"---",
		"Extracted cleanly via convrtr with Zero-Server Guarantee.",
		"",
	].join("\n");

	zipOutput["COURSE_SUMMARY.md"] = new TextEncoder().encode(summaryMd);

	onProgress?.(0.8, "COMPRESS_ZIP");
	const compressed = zipSync(zipOutput);

	onProgress?.(1.0, "DONE");
	return compressed.buffer as ArrayBuffer;
}
