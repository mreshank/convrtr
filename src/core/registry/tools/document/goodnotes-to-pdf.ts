import type { Tool } from "../../types";

export const goodnotesToPdf: Tool = {
	id: "document/goodnotes-to-pdf",
	slug: "goodnotes-to-pdf",
	category: "document",
	kind: "extract",
	accept: {
		mime: [
			"application/x-goodnotes",
			"application/zip",
			"application/octet-stream",
		],
		ext: ["goodnotes"],
	},
	output: { ext: "pdf", mime: "application/pdf" },
	engines: ["extract:goodnotes-to-pdf"],
	quality: {
		losslessAvailable: true,
		defaultPreset: "lossless",
		presets: [
			{
				id: "lossless",
				label: "Vector Lossless",
				explanation:
					"Merges the notebook's imported PDF pages and inserted pictures into a single PDF without re-encoding them. Handwriting drawn in GoodNotes is stored as app-specific stroke data and is not rendered.",
				params: {},
			},
		],
		advanced: [],
	},
	seo: {
		title:
			"GoodNotes to PDF — Convert .goodnotes Notebooks to PDF Online Free | convrtr",
		h1: "Convert GoodNotes to PDF",
		intent:
			"Convert GoodNotes (.goodnotes) files directly into standard PDF documents in your browser. Open and read iPad/Mac lecture notes, annotated textbooks, and hand-drawn journals on Windows, Android, or Linux with zero server uploads.",
		faq: [
			{
				q: "Can I open GoodNotes files on Windows or Android?",
				a: "GoodNotes does not natively support Windows or Android without cloud sync and an active subscription. This tool extracts the original PDF pages and pictures embedded inside the .goodnotes archive and compiles them into a standard PDF you can open on any device.",
			},
			{
				q: "Will handwriting, annotations, and sketches be preserved?",
				a: "No. GoodNotes stores handwriting, typed text and shapes as its own stroke data, which this tool does not render. You get the imported PDFs and pictures the notebook contains, and the result says so whenever handwriting is left out. A notebook with handwriting only becomes its preview thumbnail. For a full export with handwriting, use Export as PDF in the GoodNotes app.",
			},
			{
				q: "Is my personal data or schoolwork kept private?",
				a: "Entirely private. Processing takes place 100% in your browser using local client-side memory. Your notebook never touches an external server or AI cloud.",
			},
		],
		related: ["document/split-pdf", "document/merge-pdf"],
	},
};
