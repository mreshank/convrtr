import type { ParamValue } from "@/core/quality";
import type { OutputSink, StreamingEngine } from "../types";
import { extractPckToZip, streamPckToZip } from "./parser";

/**
 * Extracts and unpacks all scenes, scripts, textures, and sounds from a Godot Engine
 * package (.pck) into an organized standard ZIP archive.
 *
 * Streams as well as buffering: game packs routinely run to several
 * gigabytes, and the streaming path reads only the directory up front and
 * copies each file through in bounded slices.
 */
export const pckToZipEngine: StreamingEngine = {
	id: "extract:pck-to-zip",

	async probe() {
		return true; // Pure client-side binary parser and zipper
	},

	async run(
		input: ArrayBuffer,
		_params: Record<string, ParamValue>,
		onProgress: (ratio: number, phase: string) => void,
		onNotice?: (message: string) => void,
	) {
		return extractPckToZip(input, onProgress, onNotice);
	},

	async runStream(
		input: Blob,
		_params: Record<string, ParamValue>,
		onProgress: (ratio: number, phase: string) => void,
		sink: OutputSink,
		onNotice?: (message: string) => void,
	) {
		await streamPckToZip(input, onProgress, sink, onNotice);
	},
};
