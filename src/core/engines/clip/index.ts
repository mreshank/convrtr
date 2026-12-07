import type { ParamValue } from "@/core/quality";
import type { Engine } from "../types";
import { extractClipPreview } from "./parser";

/**
 * Extracts the flattened canvas preview PNG from Clip Studio Paint (.clip)
 * files. The preview lives in the SQLite database embedded in the file,
 * which is opened with the shared, self-hosted sql.js.
 */
export const clipToPngEngine: Engine = {
	id: "extract:clip-to-png",

	async probe() {
		return true; // sql.js loads on demand; placement decides, not support
	},

	async run(
		input: ArrayBuffer,
		_params: Record<string, ParamValue>,
		onProgress: (ratio: number, phase: string) => void,
	) {
		onProgress(0.2, "SCAN");
		const output = await extractClipPreview(input);
		onProgress(1, "DONE");
		return output;
	},
};
