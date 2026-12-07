import type { ParamValue } from "@/core/quality";
import type { Engine } from "../types";
import { extractGoodnotesToPdf } from "./parser";

/**
 * Compiles a GoodNotes (.goodnotes) notebook's imported PDFs and pictures into
 * one PDF. Handwriting is GoodNotes stroke data and is not rendered; the
 * engine says so through a notice rather than implying a complete export.
 */
export const goodnotesToPdfEngine: Engine = {
	id: "extract:goodnotes-to-pdf",

	async probe() {
		return true; // Pure client-side zip parsing and PDF generation
	},

	async run(
		input: ArrayBuffer,
		_params: Record<string, ParamValue>,
		onProgress: (ratio: number, phase: string) => void,
		onNotice?: (message: string) => void,
	) {
		return await extractGoodnotesToPdf(input, onProgress, onNotice);
	},
};
