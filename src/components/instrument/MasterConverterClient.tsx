"use client";

import dynamic from "next/dynamic";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { ErrorPanel } from "@/components/instrument/ErrorPanel";
import { HeavyDownloadGate } from "@/components/instrument/HeavyDownloadGate";
import { addHistoryRecord } from "@/core/history/store";
import {
	consumeStagedFiles,
	createOutputFile,
	outputFilename,
	readFile,
	type StagedConversion,
	saveOutput,
} from "@/core/io";
import { preflight } from "@/core/io/preflight";
import {
	clearActiveSession,
	loadActiveSession,
	type SerializedItem,
	saveActiveSession,
} from "@/core/io/session-store";
import { type ZipEntry, zipOutputs } from "@/core/io/zip";
import { JobError, runJob, runManyJob } from "@/core/pipeline/client";
import {
	readDeviceMemoryGb,
	resolveConcurrency,
	runPool,
} from "@/core/pipeline/pool";
import type { ErrorCode } from "@/core/pipeline/protocol";
import { initialQuality, type QualityState } from "@/core/quality";
import {
	getTool,
	QUALITY_PRESETS,
	type QualityPreset,
	TOOLS,
	type Tool,
} from "@/core/registry";
import {
	detectFileExtension,
	findConversionRoute,
	findToolForConversion,
	getAllTargetFormats,
	getAvailableTargetFormatsForFile,
	getCommonTargetFormats,
} from "@/core/registry/converter-match";
import {
	formatBytes,
	formatDelta,
	formatDuration,
	formatPercent,
} from "@/lib/format";
import { consumeLaunchedFiles } from "@/lib/launch-queue";
import { CHROME_EXTENSION_URL } from "@/lib/site";
import { fileAutoTicket } from "@/lib/support-tickets";

const HEAVY_DOWNLOAD_KEY = "convrtr:heavy-download-allowed";

// The warp behind the in-progress readout: the visual form of "the engines
// are working locally". Mounted only while a batch converts, so completion
// tears the whole WebGL context down instead of idling it beside real work.
// Dynamic with no SSR keeps the 3D stack out of the initial bundle.
const ConversionWarp = dynamic(
	() => import("@/components/effects/Hyperspeed"),
	{ ssr: false },
);

export type MasterItem = {
	id: string;
	file: File;
	ext: string;
	selected: boolean;
	targetExt: string;
	targetId?: string;
	toolId?: string;
	tool?: Tool;
	route?: Tool[];
	customParams?: Record<string, number | string | boolean>;
	isConfigOpen?: boolean;
	status: "idle" | "queued" | "converting" | "done" | "error" | "cancelled";
	ratio: number;
	phase: string;
	output?: ArrayBuffer;
	outputSize?: number;
	durationMs?: number;
	errorDetail?: string;
	outputName?: string;
	error?: { code: ErrorCode; message: string };
	lineage?: { parentName: string; step: number };
};

export type ConfiguredPreset = {
	from: string;
	to: string;
};

const ALL_ACCEPTS = {
	ext: Array.from(new Set(TOOLS.flatMap((t) => t.accept.ext))),
	mime: Array.from(new Set(TOOLS.flatMap((t) => t.accept.mime))),
};

const POPULAR_CATEGORIES = [
	{ label: "IMAGE", formats: ["PNG", "JPG", "WEBP", "AVIF", "HEIC", "SVG"] },
	{ label: "VIDEO", formats: ["MP4", "WEBM", "MOV", "AVI"] },
	{ label: "AUDIO", formats: ["MP3", "WAV", "FLAC", "AAC"] },
	{ label: "DOCS", formats: ["PDF"] },
];

export type FileCategory =
	| "all"
	| "image"
	| "video"
	| "audio"
	| "document"
	| "other";

function categorizeFile(ext: string): FileCategory {
	const e = ext.toLowerCase();
	if (
		[
			"png",
			"jpg",
			"jpeg",
			"webp",
			"avif",
			"heic",
			"svg",
			"gif",
			"jxl",
		].includes(e)
	)
		return "image";
	if (["mp4", "webm", "mov", "mkv", "avi"].includes(e)) return "video";
	if (["mp3", "wav", "flac", "aac", "opus", "m4a", "ogg"].includes(e))
		return "audio";
	if (["pdf"].includes(e)) return "document";
	return "other";
}

const TABLE_MIN_WIDTH = 640;

function CategoryGlyph({ category }: { category: FileCategory }) {
	switch (category) {
		case "image":
			return (
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					style={{ color: "var(--accent)" }}
				>
					<rect x="3" y="3" width="18" height="18" rx="0" />
					<circle cx="8.5" cy="8.5" r="1.5" />
					<polyline points="21 15 16 10 5 21" />
				</svg>
			);
		case "video":
			return (
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					style={{ color: "var(--accent)" }}
				>
					<rect x="2" y="2" width="20" height="20" rx="0" />
					<polygon points="10 8 16 12 10 16 10 8" />
				</svg>
			);
		case "audio":
			return (
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					style={{ color: "var(--accent)" }}
				>
					<path d="M9 18V5l12-2v13" />
					<circle cx="6" cy="18" r="3" />
					<circle cx="18" cy="16" r="3" />
				</svg>
			);
		case "document":
			return (
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					style={{ color: "var(--accent)" }}
				>
					<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
					<polyline points="14 2 14 8 20 8" />
					<line x1="16" y1="13" x2="8" y2="13" />
					<line x1="16" y1="17" x2="8" y2="17" />
				</svg>
			);
		default:
			return (
				<svg
					width="14"
					height="14"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					style={{ color: "var(--ink-muted)" }}
				>
					<polyline points="21 8 21 21 3 21 3 8" />
					<rect x="1" y="3" width="22" height="5" />
					<line x1="10" y1="12" x2="14" y2="12" />
				</svg>
			);
	}
}

/**
 * Encapsulated image micro-thumbnail with automatic URL cleanup
 */
function ImageMicroThumbnail({ file }: { file: File }) {
	const [thumbUrl, setThumbUrl] = useState<string | null>(null);

	useEffect(() => {
		const isImg =
			file.type.startsWith("image/") ||
			["png", "jpg", "jpeg", "webp", "avif", "gif", "svg"].some((e) =>
				file.name.toLowerCase().endsWith(`.${e}`),
			);
		if (!isImg) return;

		let url = "";
		try {
			url = URL.createObjectURL(file);
			setThumbUrl(url);
		} catch {
			// URL creation failed (e.g. invalid file buffer)
		}

		return () => {
			if (url) URL.revokeObjectURL(url);
		};
	}, [file]);

	if (!thumbUrl) return null;

	return (
		// biome-ignore lint/performance/noImgElement: client-side blob object URL
		<img
			src={thumbUrl}
			alt=""
			className="h-5 w-5 object-cover shrink-0 border"
			style={{
				borderColor: "var(--rule)",
				borderRadius: "var(--radius)",
			}}
		/>
	);
}

/**
 * Preview modal for inspecting converted image output
 */
function ImagePreviewModal({
	item,
	onClose,
	onSave,
}: {
	item: MasterItem;
	onClose: () => void;
	onSave: () => void;
}) {
	const [previewUrl, setPreviewUrl] = useState<string | null>(null);

	useEffect(() => {
		if (!item.output || !item.tool) return;
		let url = "";
		try {
			const blob = new Blob([item.output], { type: item.tool.output.mime });
			url = URL.createObjectURL(blob);
			setPreviewUrl(url);
		} catch {
			// fallback
		}

		return () => {
			if (url) URL.revokeObjectURL(url);
		};
	}, [item]);

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={`Preview converted ${item.file.name}`}
			className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
		>
			<div
				className="flex flex-col gap-4 border p-6 max-w-xl w-full"
				style={{
					background: "var(--ground)",
					borderColor: "var(--rule-strong)",
					borderRadius: "var(--radius)",
				}}
			>
				<div
					className="flex items-center justify-between border-b pb-3"
					style={{ borderColor: "var(--rule)" }}
				>
					<div className="flex items-center gap-2">
						<span
							className="mono text-[11px] font-medium"
							style={{ color: "var(--accent)" }}
						>
							[ OUTPUT PREVIEW ]
						</span>
						<span className="mono text-[12px] truncate max-w-xs">
							{item.file.name}
						</span>
					</div>
					<button
						type="button"
						onClick={onClose}
						className="mono text-[14px]"
						style={{ color: "var(--ink-muted)", cursor: "pointer" }}
					>
						✕
					</button>
				</div>

				{/* Preview Image Container */}
				<div
					className="flex items-center justify-center border p-4 max-h-80 overflow-hidden"
					style={{
						borderColor: "var(--rule)",
						background: "var(--surface)",
						borderRadius: "var(--radius)",
					}}
				>
					{previewUrl ? (
						// biome-ignore lint/performance/noImgElement: client-side blob object URL
						<img
							src={previewUrl}
							alt={`Converted output of ${item.file.name}`}
							className="max-h-72 object-contain"
						/>
					) : (
						<span
							className="mono text-[12px]"
							style={{ color: "var(--ink-muted)" }}
						>
							Preview not available for this binary format
						</span>
					)}
				</div>

				{/* Metrics readout */}
				<div
					className="flex flex-wrap items-center justify-between gap-2 border px-3 py-2"
					style={{
						borderColor: "var(--rule)",
						borderRadius: "var(--radius)",
						background: "var(--surface)",
					}}
				>
					<span
						className="mono text-[11px]"
						style={{ color: "var(--ink-muted)" }}
					>
						ORIGINAL: {formatBytes(item.file.size)} ({item.ext.toUpperCase()})
					</span>
					<span className="mono text-[11px]" style={{ color: "var(--accent)" }}>
						OUTPUT: {item.outputSize ? formatBytes(item.outputSize) : "—"} (
						{item.targetExt.toUpperCase()})
					</span>
					{item.outputSize && (
						<span
							className="mono text-[11px] font-medium px-1.5 py-0.5"
							style={{
								background: "var(--accent)",
								color: "var(--ground)",
								borderRadius: "var(--radius-pill)",
							}}
						>
							SAVED {formatDelta(item.file.size, item.outputSize)}
						</span>
					)}
				</div>

				{/* Action buttons */}
				<div className="flex items-center justify-end gap-3 pt-2">
					<button
						type="button"
						onClick={onClose}
						className="mono border px-3 py-1.5 text-[12px]"
						style={{
							borderColor: "var(--rule-strong)",
							color: "var(--ink-muted)",
							borderRadius: "var(--radius-pill)",
							background: "transparent",
							cursor: "pointer",
						}}
					>
						CLOSE
					</button>
					<button
						type="button"
						onClick={() => {
							onSave();
							onClose();
						}}
						className="mono border px-4 py-1.5 text-[12px] font-medium"
						style={{
							borderColor: "var(--accent)",
							background: "var(--accent)",
							color: "var(--ground)",
							borderRadius: "var(--radius-pill)",
							cursor: "pointer",
						}}
					>
						DOWNLOAD FILE
					</button>
				</div>
			</div>
		</div>
	);
}

const cellStyle = {
	borderColor: "var(--rule)",
} as const;

export function MasterConverterClient({
	initialFrom,
	initialTo,
	showExtensionCallout = true,
	persistSession = false,
}: {
	initialFrom?: string;
	initialTo?: string;
	showExtensionCallout?: boolean;
	persistSession?: boolean;
} = {}) {
	const fileInputId = useId();
	const addMoreInputId = useId();
	const secondaryDropInputId = useId();
	const [items, setItems] = useState<MasterItem[]>([]);
	const [a11yAnnouncement, setA11yAnnouncement] = useState("");
	const [configuredPreset, setConfiguredPreset] =
		useState<ConfiguredPreset | null>(() => {
			const f = (initialFrom ?? "").trim().toUpperCase();
			const t = (initialTo ?? "").trim().toUpperCase();
			if (f && t) return { from: f, to: t };
			return null;
		});
	const [globalTarget, setGlobalTarget] = useState<string>(() => {
		if (initialTo) return initialTo.trim().toLowerCase();
		return "";
	});
	const [qualityPreset, setQualityPreset] = useState<QualityPreset>("balanced");
	const [isConverting, setIsConverting] = useState(false);
	const [elapsedSeconds, setElapsedSeconds] = useState(0);
	const [dropActive, setDropActive] = useState(false);
	const [showHeavyGate, setShowHeavyGate] = useState(false);
	const [heavyTool, setHeavyTool] = useState<Tool | null>(null);
	const [topError, setTopError] = useState<{
		code: ErrorCode;
		detail: string;
		report?: { toolId: string; inputName?: string };
	} | null>(null);

	// Table search, category filtering and sorting state
	const [tableSearch, setTableSearch] = useState("");
	const [statusFilter, setStatusFilter] = useState<
		"all" | "ready" | "done" | "error"
	>("all");
	const [categoryFilter, setCategoryFilter] = useState<FileCategory>("all");
	const [sortColumn, setSortColumn] = useState<
		"name" | "size" | "status" | "default"
	>("default");
	const [sortAsc, setSortAsc] = useState(true);

	// Preview modal state
	const [activePreviewItem, setActivePreviewItem] = useState<MasterItem | null>(
		null,
	);

	// Copy report state
	const [copiedReport, setCopiedReport] = useState(false);

	// Chained conversion notice banner
	const [chainedNotice, setChainedNotice] = useState<string | null>(null);

	const controllerRef = useRef<AbortController | null>(null);
	const startedAtRef = useRef<number>(0);
	const addMoreInputRef = useRef<HTMLInputElement>(null);
	const runConversionBatchRef = useRef<
		((toConvert: MasterItem[]) => Promise<void>) | null
	>(null);

	// Read URL query parameters on mount
	useEffect(() => {
		if (typeof window !== "undefined") {
			const sp = new URLSearchParams(window.location.search);
			const f = (sp.get("from") ?? "").trim().toUpperCase();
			const t = (sp.get("to") ?? "").trim().toUpperCase();
			if (f && t) {
				setConfiguredPreset({ from: f, to: t });
				setGlobalTarget(t.toLowerCase());
			} else if (t) {
				setGlobalTarget(t.toLowerCase());
			}
		}
	}, []);

	const canReverse = useMemo(() => {
		if (!configuredPreset) return false;
		const rev = findToolForConversion(
			configuredPreset.to,
			configuredPreset.from,
		);
		return !!rev;
	}, [configuredPreset]);

	const handleSwapPreset = () => {
		if (!configuredPreset) return;
		const swapped = { from: configuredPreset.to, to: configuredPreset.from };
		setConfiguredPreset(swapped);
		setGlobalTarget(swapped.to.toLowerCase());
		if (typeof window !== "undefined") {
			const url = new URL(window.location.href);
			url.searchParams.set("from", swapped.from.toLowerCase());
			url.searchParams.set("to", swapped.to.toLowerCase());
			window.history.replaceState({}, "", url.toString());
		}
		setItems((prev) =>
			prev.map((item) => {
				if (item.status === "idle" && item.ext.toUpperCase() === swapped.from) {
					const tool = findToolForConversion(
						item.ext,
						swapped.to.toLowerCase(),
					);
					return {
						...item,
						targetExt: swapped.to.toLowerCase(),
						toolId: tool?.id,
						tool,
					};
				}
				return item;
			}),
		);
	};

	const handleResetPreset = () => {
		setConfiguredPreset(null);
		setGlobalTarget("");
		if (typeof window !== "undefined") {
			const url = new URL(window.location.href);
			url.searchParams.delete("from");
			url.searchParams.delete("to");
			window.history.replaceState({}, "", url.pathname);
		}
	};

	// Track elapsed time during conversion
	useEffect(() => {
		if (!isConverting) return;
		const timer = window.setInterval(() => {
			setElapsedSeconds((Date.now() - startedAtRef.current) / 1000);
		}, 100);
		return () => window.clearInterval(timer);
	}, [isConverting]);

	// Ingest dropped or picked files
	const handleFiles = (newFiles: (File | StagedConversion)[]) => {
		if (newFiles.length === 0) return;

		const files = newFiles.map((item) =>
			item instanceof File ? item : item.file,
		);
		const largest = files.reduce(
			(worst, candidate) => (candidate.size > worst.size ? candidate : worst),
			files[0] ?? new File([], ""),
		);
		const verdict = preflight(largest.size);
		if (!verdict.ok) {
			setTopError({
				code: "OUT_OF_MEMORY",
				detail: `${verdict.reason} ${verdict.suggestion}`,
			});
			return;
		}

		setTopError(null);

		const createdItems: MasterItem[] = newFiles.map((item, index) => {
			const file = item instanceof File ? item : item.file;
			const stagedTarget = !(item instanceof File) ? item.targetExt : undefined;
			const parentName = !(item instanceof File) ? item.parentName : undefined;
			const step = !(item instanceof File) ? item.step : undefined;
			const ext = detectFileExtension(file);
			const availableTargets = getAvailableTargetFormatsForFile(file);

			// Choose default target: use stagedTarget if valid, else preset if file matches, else globalTarget, else first available
			let defaultTarget = "";
			if (
				stagedTarget &&
				availableTargets.some((t) => t.ext === stagedTarget)
			) {
				defaultTarget = stagedTarget;
			} else if (
				configuredPreset &&
				ext.toUpperCase() === configuredPreset.from &&
				availableTargets.some(
					(t) => t.ext.toUpperCase() === configuredPreset.to,
				)
			) {
				defaultTarget = configuredPreset.to.toLowerCase();
			} else if (
				globalTarget &&
				availableTargets.some((t) => t.ext === globalTarget)
			) {
				defaultTarget = globalTarget;
			} else if (availableTargets.length > 0) {
				defaultTarget = availableTargets[0]?.ext ?? "";
			}

			const matchedTarget = availableTargets.find(
				(t) => t.id === defaultTarget || t.ext === defaultTarget,
			);
			const routeInfo = defaultTarget
				? findConversionRoute(ext, defaultTarget)
				: undefined;
			const tool =
				matchedTarget?.tool ??
				routeInfo?.tool ??
				(defaultTarget ? findToolForConversion(ext, defaultTarget) : undefined);
			const route =
				matchedTarget?.route ?? routeInfo?.route ?? (tool ? [tool] : undefined);
			const targetId = matchedTarget?.id ?? defaultTarget;
			const finalTargetExt = matchedTarget?.ext ?? defaultTarget;

			return {
				id: `${file.name}-${file.size}-${Date.now()}-${index}`,
				file,
				ext,
				selected: true,
				targetExt: finalTargetExt,
				targetId,
				toolId: tool?.id,
				tool,
				route,
				status: "idle",
				ratio: 0,
				phase: "",
				lineage: parentName ? { parentName, step: step ?? 2 } : undefined,
			};
		});

		setItems((prev) => {
			const merged = [...prev, ...createdItems];
			// If all newly added files share a common target and no global target is set, initialize it
			const common = getCommonTargetFormats(merged.map((m) => m.file));
			if (!globalTarget && common.length > 0) {
				const chosen = configuredPreset?.to.toLowerCase() ?? common[0];
				if (chosen) setGlobalTarget(chosen);
			}
			return merged;
		});
	};

	// Ingest any staged files waiting from another converter session
	// biome-ignore lint/correctness/useExhaustiveDependencies: Ingest staged files once on mount
	useEffect(() => {
		const staged = consumeStagedFiles();
		if (staged.length > 0) {
			handleFiles(staged);
		}
		// Files opened with the installed app (manifest file_handlers).
		consumeLaunchedFiles(handleFiles);

		const onIngest = (
			e: CustomEvent<{ files: (File | StagedConversion)[] }>,
		) => {
			if (e.detail?.files && e.detail.files.length > 0) {
				handleFiles(e.detail.files);
			}
		};
		window.addEventListener(
			"convrtr:ingest" as never,
			onIngest as EventListener,
		);
		return () => {
			window.removeEventListener(
				"convrtr:ingest" as never,
				onIngest as EventListener,
			);
		};
	}, []);

	// Session Persistence: Restore session on mount when enabled
	useEffect(() => {
		if (!persistSession) return;
		let cancelled = false;

		(async () => {
			const saved = await loadActiveSession();
			if (cancelled || !saved || !saved.items || saved.items.length === 0)
				return;

			const restoredItems: MasterItem[] = saved.items.map((sItem) => {
				const file = new File([sItem.fileData], sItem.name, {
					type: sItem.type,
					lastModified: sItem.lastModified,
				});
				const availableTargets = getAvailableTargetFormatsForFile(file);
				const matchedTarget = availableTargets.find(
					(t) => t.id === sItem.targetId || t.ext === sItem.targetExt,
				);
				const routeInfo = sItem.targetExt
					? findConversionRoute(sItem.ext, sItem.targetExt)
					: undefined;
				const tool =
					matchedTarget?.tool ??
					routeInfo?.tool ??
					(sItem.targetExt
						? findToolForConversion(sItem.ext, sItem.targetExt)
						: undefined);
				const route =
					matchedTarget?.route ??
					routeInfo?.route ??
					(tool ? [tool] : undefined);

				return {
					id: sItem.id,
					file,
					ext: sItem.ext,
					selected: sItem.selected,
					targetExt: sItem.targetExt,
					targetId: sItem.targetId,
					toolId: tool?.id ?? sItem.toolId,
					tool,
					route,
					customParams: sItem.customParams,
					status: sItem.status === "converting" ? "queued" : sItem.status,
					ratio: sItem.ratio,
					phase: sItem.phase,
					output: sItem.output,
					outputSize: sItem.outputSize,
					outputName: sItem.outputName,
					durationMs: sItem.durationMs,
					errorDetail: sItem.errorDetail,
					error: sItem.error,
					lineage: sItem.lineage,
				};
			});

			setItems(restoredItems);
			if (saved.globalTarget) setGlobalTarget(saved.globalTarget);
			if (saved.qualityPreset)
				setQualityPreset(saved.qualityPreset as QualityPreset);
			if (saved.configuredPreset) setConfiguredPreset(saved.configuredPreset);

			setA11yAnnouncement(
				`Resumed session with ${restoredItems.length} file${restoredItems.length === 1 ? "" : "s"}.`,
			);

			const queued = restoredItems.filter(
				(i) => i.status === "queued" && i.targetExt && i.tool,
			);
			if (queued.length > 0) {
				setTimeout(() => {
					runConversionBatchRef.current?.(queued);
				}, 150);
			}
		})();

		return () => {
			cancelled = true;
		};
	}, [persistSession]);

	// Session Persistence: Debounced save when items or queue settings change
	useEffect(() => {
		if (!persistSession) return;
		if (items.length === 0) {
			void clearActiveSession();
			return;
		}

		const timer = setTimeout(async () => {
			try {
				const serializedItems: SerializedItem[] = await Promise.all(
					items.map(async (item) => {
						const fileData = await item.file.arrayBuffer();
						return {
							id: item.id,
							name: item.file.name,
							size: item.file.size,
							type: item.file.type,
							lastModified: item.file.lastModified,
							fileData,
							ext: item.ext,
							selected: item.selected,
							targetExt: item.targetExt,
							targetId: item.targetId,
							toolId: item.toolId,
							customParams: item.customParams,
							status: item.status,
							ratio: item.ratio,
							phase: item.phase,
							output: item.output,
							outputSize: item.outputSize,
							outputName: item.outputName,
							durationMs: item.durationMs,
							errorDetail: item.errorDetail,
							error: item.error,
							lineage: item.lineage,
						};
					}),
				);

				await saveActiveSession({
					updatedAt: Date.now(),
					globalTarget,
					qualityPreset,
					configuredPreset,
					items: serializedItems,
				});
			} catch (err) {
				console.warn("[convrtr:session] Auto-save error:", err);
			}
		}, 350);

		return () => clearTimeout(timer);
	}, [items, persistSession, globalTarget, qualityPreset, configuredPreset]);

	// Session Persistence: Immediate flush on view transition event
	useEffect(() => {
		if (!persistSession) return;

		const handleFlush = async (e: Event) => {
			const customEvent = e as CustomEvent<{ callback?: () => void }>;
			if (items.length === 0) {
				await clearActiveSession();
				customEvent.detail?.callback?.();
				return;
			}

			try {
				const serializedItems: SerializedItem[] = await Promise.all(
					items.map(async (item) => {
						const fileData = await item.file.arrayBuffer();
						return {
							id: item.id,
							name: item.file.name,
							size: item.file.size,
							type: item.file.type,
							lastModified: item.file.lastModified,
							fileData,
							ext: item.ext,
							selected: item.selected,
							targetExt: item.targetExt,
							targetId: item.targetId,
							toolId: item.toolId,
							customParams: item.customParams,
							status: item.status,
							ratio: item.ratio,
							phase: item.phase,
							output: item.output,
							outputSize: item.outputSize,
							outputName: item.outputName,
							durationMs: item.durationMs,
							errorDetail: item.errorDetail,
							error: item.error,
							lineage: item.lineage,
						};
					}),
				);

				await saveActiveSession({
					updatedAt: Date.now(),
					globalTarget,
					qualityPreset,
					configuredPreset,
					items: serializedItems,
				});
			} catch (err) {
				console.warn("[convrtr:session] Flush session failed:", err);
			} finally {
				customEvent.detail?.callback?.();
			}
		};

		window.addEventListener("convrtr:flush-session", handleFlush);
		return () => {
			window.removeEventListener("convrtr:flush-session", handleFlush);
		};
	}, [items, persistSession, globalTarget, qualityPreset, configuredPreset]);

	const selectedItems = items.filter((item) => item.selected);
	const selectedCount = selectedItems.length;
	const totalCount = items.length;
	const selectedBytes = selectedItems.reduce(
		(sum, item) => sum + item.file.size,
		0,
	);

	// Compute shared and all target formats across selected items
	const selectedFiles = selectedItems.map((item) => item.file);
	const commonTargets = getCommonTargetFormats(selectedFiles);
	const allAvailableTargets = getAllTargetFormats(selectedFiles);

	// Detected format breakdown (e.g. PNG: 3, PDF: 1)
	const formatBreakdown = useMemo(() => {
		const counts: Record<string, number> = {};
		for (const item of items) {
			const tag = item.ext.toUpperCase() || "UNKNOWN";
			counts[tag] = (counts[tag] ?? 0) + 1;
		}
		return Object.entries(counts).sort((a, b) => b[1] - a[1]);
	}, [items]);

	// Detected available categories in current queue
	const availableCategories = useMemo(() => {
		const set = new Set<FileCategory>();
		for (const item of items) {
			set.add(categorizeFile(item.ext));
		}
		return Array.from(set);
	}, [items]);

	// Selected PDFs count for merge capability
	const selectedPdfs = useMemo(
		() => items.filter((i) => i.selected && i.ext.toLowerCase() === "pdf"),
		[items],
	);
	const canMergePdfs = selectedPdfs.length >= 2;

	// Apply a global target format across all compatible selected items
	const applyGlobalTarget = (target: string) => {
		setGlobalTarget(target);
		setItems((prev) =>
			prev.map((item) => {
				if (!item.selected) return item;
				const available = getAvailableTargetFormatsForFile(item.file);
				const matched = available.find(
					(t) => t.id === target || t.ext === target,
				);
				if (!matched) return item;

				const routeInfo = findConversionRoute(item.ext, target);
				const tool =
					matched.tool ??
					routeInfo?.tool ??
					findToolForConversion(item.ext, target);
				const route =
					matched.route ?? routeInfo?.route ?? (tool ? [tool] : undefined);
				const targetExt =
					matched.ext ??
					routeInfo?.tool.output.ext ??
					target.split(":")[0] ??
					"";

				return {
					...item,
					targetExt,
					targetId: matched.id,
					toolId: tool?.id,
					tool,
					route,
				};
			}),
		);
	};

	// Toggle individual item selection
	const toggleItemSelection = (id: string) => {
		setItems((prev) =>
			prev.map((item) =>
				item.id === id ? { ...item, selected: !item.selected } : item,
			),
		);
	};

	// Select / Deselect all
	const setAllSelection = (selected: boolean) => {
		setItems((prev) => prev.map((item) => ({ ...item, selected })));
	};

	const invertSelection = () => {
		setItems((prev) =>
			prev.map((item) => ({ ...item, selected: !item.selected })),
		);
	};

	const removeUnselected = () => {
		setItems((prev) => prev.filter((item) => item.selected));
	};

	const pruneCompleted = () => {
		setItems((prev) => prev.filter((item) => item.status !== "done"));
	};

	const removeItem = (id: string) => {
		setItems((prev) => prev.filter((item) => item.id !== id));
	};

	const clearAll = () => {
		if (isConverting && controllerRef.current) {
			controllerRef.current.abort();
		}
		setItems([]);
		setTopError(null);
		setIsConverting(false);
	};

	// Toggle parameter customization drawer for a single item
	const toggleItemConfig = (id: string) => {
		setItems((prev) =>
			prev.map((item) =>
				item.id === id ? { ...item, isConfigOpen: !item.isConfigOpen } : item,
			),
		);
	};

	// Update custom parameter for a single item
	const updateItemParam = (
		id: string,
		paramKey: string,
		paramVal: number | string | boolean,
	) => {
		setItems((prev) =>
			prev.map((item) =>
				item.id === id
					? {
							...item,
							customParams: {
								...(item.customParams ?? {}),
								[paramKey]: paramVal,
							},
						}
					: item,
			),
		);
	};

	// Change target for a single item
	const changeItemTarget = (id: string, targetValue: string) => {
		setItems((prev) =>
			prev.map((item) => {
				if (item.id !== id) return item;
				const available = getAvailableTargetFormatsForFile(item.file);
				const matched = available.find(
					(t) => t.id === targetValue || t.ext === targetValue,
				);
				const routeInfo = findConversionRoute(item.ext, targetValue);
				const tool =
					matched?.tool ??
					routeInfo?.tool ??
					findToolForConversion(item.ext, targetValue);
				const route =
					matched?.route ?? routeInfo?.route ?? (tool ? [tool] : undefined);
				const targetExt =
					matched?.ext ??
					routeInfo?.tool.output.ext ??
					targetValue.split(":")[0] ??
					"";

				return {
					...item,
					targetExt,
					targetId: matched?.id ?? targetValue,
					toolId: tool?.id,
					tool,
					route,
				};
			}),
		);
	};

	// Multi-file PDF merge handler
	const handleMergePdfs = async () => {
		if (selectedPdfs.length < 2) return;
		const pdfMergeTool =
			getTool("document/merge-pdf") ??
			TOOLS.find((t) => t.id === "document/merge-pdf");
		if (!pdfMergeTool) return;

		setIsConverting(true);
		setTopError(null);
		const controller = new AbortController();
		controllerRef.current = controller;
		startedAtRef.current = Date.now();

		try {
			const inputs = await Promise.all(
				selectedPdfs.map((item) => readFile(item.file)),
			);
			const output = await runManyJob(
				{
					id: `merge-${Date.now()}`,
					engines: pdfMergeTool.engines,
					inputs,
					params: {},
					mode: "many",
				},
				() => {},
				controller.signal,
			);

			const outName = `merged-${selectedPdfs.length}-files.pdf`;
			await saveOutput(output, outName, "application/pdf");
			addHistoryRecord({
				toolId: pdfMergeTool.id,
				category: "document",
				inputName: `${selectedPdfs.length} files combined`,
				inputSize: selectedPdfs.reduce((sum, item) => sum + item.file.size, 0),
				outputName: outName,
				outputSize: output.byteLength,
				durationMs: Date.now() - startedAtRef.current,
				status: "success",
			});

			setChainedNotice(
				`Successfully merged ${selectedPdfs.length} PDFs into "${outName}". Download initiated.`,
			);
		} catch (err) {
			if (controller.signal.aborted) return;
			const code: ErrorCode =
				err instanceof JobError ? err.code : "ENGINE_FAILURE";
			const detail =
				err instanceof Error ? err.message : "Failed to merge PDF files";
			fileAutoTicket({
				errorCode: code,
				errorMessage: detail,
				toolIds: [pdfMergeTool.id],
				operation: "merge-pdf",
				fileName: `${selectedPdfs.length} files combined`,
				fileSize: selectedPdfs.reduce((sum, item) => sum + item.file.size, 0),
				inputExt: "pdf",
				target: "pdf",
				presetId: qualityPreset,
				durationMs: Date.now() - startedAtRef.current,
			});
			setTopError({
				code,
				detail,
				report: {
					toolId: pdfMergeTool.id,
					inputName: `${selectedPdfs.length} files combined`,
				},
			});
		} finally {
			setIsConverting(false);
		}
	};

	// Download individual item output
	const handleSaveRow = async (item: MasterItem) => {
		if (!item.output || !item.tool) return;
		const filename = outputFilename(item.file.name, item.tool.output.ext);
		await saveOutput(item.output, filename, item.tool.output.mime);
	};

	// Download all completed items as ZIP
	const handleDownloadAllZip = async () => {
		const doneItems = items.filter(
			(item) => item.status === "done" && item.output,
		);
		if (doneItems.length === 0) return;

		const entries: ZipEntry[] = doneItems.map((item) => {
			const ext = item.tool?.output.ext ?? item.targetExt;
			return {
				name: outputFilename(item.file.name, ext),
				data: item.output as ArrayBuffer,
			};
		});

		const zipBlob = await zipOutputs(entries);
		const arrayBuffer = await zipBlob.arrayBuffer();
		await saveOutput(arrayBuffer, "convrtr-converted.zip", "application/zip");
	};

	// Continue a single completed item's output into the queue for next conversion
	const handleContinueRow = (item: MasterItem, targetExt?: string) => {
		if (!item.output) return;
		const ext = item.tool?.output.ext ?? item.targetExt;
		const filename = item.outputName ?? outputFilename(item.file.name, ext);
		const mime = item.tool?.output.mime ?? "application/octet-stream";
		const nextFile = createOutputFile(item.output, filename, mime);

		// Unselect the finished item so only the new item will be queued
		setItems((prev) =>
			prev.map((m) => (m.id === item.id ? { ...m, selected: false } : m)),
		);

		const step = (item.lineage?.step ?? 1) + 1;
		handleFiles([
			{
				file: nextFile,
				targetExt,
				parentName: item.file.name,
				step,
			},
		]);
		setChainedNotice(
			targetExt
				? `Loaded "${filename}" targeting → ${targetExt.toUpperCase()} (Step ${step}).`
				: `Loaded "${filename}" for next conversion (Step ${step}).`,
		);
	};

	// Continue selected (or all) completed outputs into the queue
	const handleContinueOutputs = (
		targetItems?: MasterItem[],
		targetExt?: string,
	) => {
		const done = items.filter((item) => item.status === "done" && item.output);
		const selectedDone = items.filter(
			(item) => item.selected && item.status === "done" && item.output,
		);
		const toContinue =
			targetItems ?? (selectedDone.length > 0 ? selectedDone : done);
		if (toContinue.length === 0) return;

		const nextStaged: StagedConversion[] = [];
		const continueIds = new Set(toContinue.map((m) => m.id));

		for (const item of toContinue) {
			if (!item.output) continue;
			const ext = item.tool?.output.ext ?? item.targetExt;
			const filename = item.outputName ?? outputFilename(item.file.name, ext);
			const mime = item.tool?.output.mime ?? "application/octet-stream";
			const nextFile = createOutputFile(item.output, filename, mime);
			const step = (item.lineage?.step ?? 1) + 1;
			nextStaged.push({
				file: nextFile,
				targetExt,
				parentName: item.file.name,
				step,
			});
		}

		if (nextStaged.length === 0) return;

		// Unselect continued items
		setItems((prev) =>
			prev.map((m) => (continueIds.has(m.id) ? { ...m, selected: false } : m)),
		);

		handleFiles(nextStaged);
		setChainedNotice(
			`Loaded ${nextStaged.length} output file${nextStaged.length === 1 ? "" : "s"} for next conversion.`,
		);
	};

	// Initiate conversion
	const startConversion = async () => {
		const toConvert = items.filter(
			(item) => item.selected && item.targetExt && item.tool,
		);
		if (toConvert.length === 0) return;

		// Heavy download check (bypassed in extension where codecs are locally bundled)
		const isExtension =
			typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
		const heavy = toConvert.find(
			(item) => item.tool?.heavyDownloadMb && item.tool.heavyDownloadMb > 0,
		);
		if (heavy?.tool && !isExtension) {
			try {
				if (localStorage.getItem(HEAVY_DOWNLOAD_KEY) !== "yes") {
					setHeavyTool(heavy.tool);
					setShowHeavyGate(true);
					return;
				}
			} catch {
				// Storage unreadable, show gate
				setHeavyTool(heavy.tool);
				setShowHeavyGate(true);
				return;
			}
		}

		runConversionBatch(toConvert);
	};

	const acceptHeavyDownload = () => {
		try {
			localStorage.setItem(HEAVY_DOWNLOAD_KEY, "yes");
		} catch {
			// Storage error, proceed regardless
		}
		setShowHeavyGate(false);
		setHeavyTool(null);
		const toConvert = items.filter(
			(item) => item.selected && item.targetExt && item.tool,
		);
		runConversionBatch(toConvert);
	};

	const retryItem = (id: string) => {
		const item = items.find((i) => i.id === id);
		if (!item?.tool) return;
		runConversionBatch([item]);
	};

	const retryAllFailed = () => {
		const failed = items.filter((i) => i.status === "error" && i.tool);
		if (failed.length === 0) return;
		runConversionBatch(failed);
	};

	const runConversionBatch = async (toConvert: MasterItem[]) => {
		runConversionBatchRef.current = runConversionBatch;
		const controller = new AbortController();
		controllerRef.current = controller;
		startedAtRef.current = Date.now();
		setIsConverting(true);
		setTopError(null);
		setA11yAnnouncement(
			`Starting conversion for ${toConvert.length} file${toConvert.length === 1 ? "" : "s"}.`,
		);

		// Initialize selected items as queued
		setItems((prev) =>
			prev.map((item) => {
				if (toConvert.some((t) => t.id === item.id)) {
					return {
						...item,
						status: "queued",
						ratio: 0,
						phase: "QUEUED",
						error: undefined,
					};
				}
				return item;
			}),
		);

		const concurrency = resolveConcurrency(
			typeof navigator !== "undefined"
				? navigator.hardwareConcurrency
				: undefined,
			undefined,
			readDeviceMemoryGb(),
		);

		const tasks = toConvert.map((item) => async () => {
			if (controller.signal.aborted) {
				setItems((prev) =>
					prev.map((m) =>
						m.id === item.id ? { ...m, status: "cancelled" } : m,
					),
				);
				return;
			}

			const routeInfo =
				item.route && item.route.length > 0
					? {
							tool: item.tool ?? item.route[item.route.length - 1],
							route: item.route,
						}
					: findConversionRoute(item.ext, item.targetId ?? item.targetExt);

			const fallbackTool =
				item.tool ?? findToolForConversion(item.ext, item.targetExt);
			const route = routeInfo?.route ?? (fallbackTool ? [fallbackTool] : []);
			const finalTool = routeInfo?.tool ?? fallbackTool;

			if (!finalTool || route.length === 0) {
				// Silent admin telemetry: the visitor's error row renders
				// unchanged below; this only files the failure away.
				fileAutoTicket({
					errorCode: "UNSUPPORTED_INPUT",
					errorMessage: "No conversion path found",
					toolIds: route.map((t) => t.id),
					fileName: item.file.name,
					fileSize: item.file.size,
					inputExt: item.ext,
					target: item.targetId ?? item.targetExt,
					lineage: item.lineage,
					presetId: qualityPreset,
				});
				setItems((prev) =>
					prev.map((m) =>
						m.id === item.id
							? {
									...m,
									status: "error",
									error: {
										code: "UNSUPPORTED_INPUT",
										message: "No conversion path found",
									},
								}
							: m,
					),
				);
				return;
			}

			// Update status to converting
			setItems((prev) =>
				prev.map((m) =>
					m.id === item.id
						? { ...m, status: "converting", ratio: 0, phase: "STARTING" }
						: m,
				),
			);

			// Per-item wall clock and in-loop step cursor for failure
			// telemetry. Declared outside `try` so the `catch` below can
			// report time-to-failure and which pipeline step threw.
			let startTime = Date.now();
			let failedStepIndex = -1;
			try {
				let currentBuffer = await readFile(item.file);
				startTime = Date.now();

				for (let stepIndex = 0; stepIndex < route.length; stepIndex++) {
					if (controller.signal.aborted) {
						setItems((prev) =>
							prev.map((m) =>
								m.id === item.id ? { ...m, status: "cancelled" } : m,
							),
						);
						return;
					}

					const stepTool = route[stepIndex];
					if (!stepTool) continue;
					failedStepIndex = stepIndex;
					const isFinalStep = stepIndex === route.length - 1;
					const stepPrefix =
						route.length > 1 ? `[Step ${stepIndex + 1}/${route.length}] ` : "";

					const qualityState: QualityState = initialQuality(stepTool);
					const preset = stepTool.quality.presets.find(
						(p) => p.id === qualityPreset,
					);
					const baseParams = preset
						? { ...preset.params }
						: { ...qualityState.params };
					const params =
						isFinalStep && item.customParams
							? { ...baseParams, ...item.customParams }
							: baseParams;

					setItems((prev) =>
						prev.map((m) =>
							m.id === item.id
								? {
										...m,
										ratio: stepIndex / route.length,
										phase: `${stepPrefix}${stepTool.seo.h1 || "CONVERTING"}`,
									}
								: m,
						),
					);

					const stepOutput = await runJob(
						{
							id: `${item.id}-s${stepIndex}`,
							engines: stepTool.engines,
							params,
							input: currentBuffer,
						},
						(event) => {
							if (event.type === "progress") {
								const overallRatio = (stepIndex + event.ratio) / route.length;
								setItems((prev) =>
									prev.map((m) =>
										m.id === item.id
											? {
													...m,
													ratio: overallRatio,
													phase: `${stepPrefix}${event.phase}`,
												}
											: m,
									),
								);
							}
						},
						controller.signal,
					);

					currentBuffer = stepOutput;
				}

				const output = currentBuffer;
				const outName = outputFilename(item.file.name, finalTool.output.ext);
				addHistoryRecord({
					toolId: finalTool.id,
					category: finalTool.category,
					inputName: item.file.name,
					inputSize: item.file.size,
					outputName: outName,
					outputSize: output.byteLength,
					durationMs: Date.now() - startTime,
					status: "success",
				});

				setItems((prev) =>
					prev.map((m) =>
						m.id === item.id
							? {
									...m,
									status: "done",
									ratio: 1,
									phase: "DONE",
									output,
									outputSize: output.byteLength,
									outputName: outName,
									tool: finalTool,
									toolId: finalTool.id,
								}
							: m,
					),
				);
			} catch (err) {
				if (controller.signal.aborted) {
					setItems((prev) =>
						prev.map((m) =>
							m.id === item.id ? { ...m, status: "cancelled" } : m,
						),
					);
					return;
				}

				const code: ErrorCode =
					err instanceof JobError ? err.code : "ENGINE_FAILURE";
				const message =
					err instanceof Error ? err.message : "Conversion processing failed";

				// Silent admin telemetry -- see the no-route site above.
				fileAutoTicket({
					errorCode: code,
					errorMessage: message,
					toolIds: route.map((t) => t.id),
					failedStepIndex: failedStepIndex >= 0 ? failedStepIndex : undefined,
					fileName: item.file.name,
					fileSize: item.file.size,
					inputExt: item.ext,
					target: item.targetId ?? item.targetExt,
					lineage: item.lineage,
					presetId: qualityPreset,
					durationMs: Date.now() - startTime,
				});

				setItems((prev) =>
					prev.map((m) =>
						m.id === item.id
							? {
									...m,
									status: "error",
									error: { code, message },
								}
							: m,
					),
				);
			}
		});

		await runPool(tasks, concurrency);
		setIsConverting(false);
	};

	const cancelConversion = () => {
		if (controllerRef.current) {
			controllerRef.current.abort();
		}
		setIsConverting(false);
	};

	const doneCount = items.filter((item) => item.status === "done").length;
	const errorCount = items.filter((item) => item.status === "error").length;
	const readyCount = items.filter(
		(item) => item.status === "idle" || item.status === "queued",
	).length;
	const doneItems = items.filter(
		(item) => item.status === "done" && item.output,
	);
	const selectedDoneItems = items.filter(
		(item) => item.selected && item.status === "done" && item.output,
	);

	const chainedItems = items.filter((item) => item.lineage !== undefined);
	const chainedCount = chainedItems.length;
	const maxChainStep = items.reduce(
		(max, item) => Math.max(max, item.lineage?.step ?? 1),
		1,
	);

	// Keyboard shortcuts: Cmd+O (Open), Cmd+Enter (Convert), Cmd+D / Shift+Cmd+S (Download ZIP), Shift+Cmd+C (Continue Outputs), Cmd+A (Select All), Delete (Remove), Cmd+K (Search), Esc (Cancel)
	// biome-ignore lint/correctness/useExhaustiveDependencies: Handlers and state triggers are invoked via keyboard shortcut based on active state
	useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.tagName === "SELECT" ||
					target.isContentEditable)
			) {
				return;
			}

			const isMod = e.metaKey || e.ctrlKey;

			// Cmd+O / Ctrl+O: Open file picker
			if (isMod && !e.shiftKey && e.key.toLowerCase() === "o") {
				e.preventDefault();
				const fileInput = document.getElementById(
					fileInputId,
				) as HTMLInputElement | null;
				fileInput?.click();
				return;
			}

			// Cmd+Enter / Ctrl+Enter: Start conversion
			if (isMod && !e.shiftKey && e.key === "Enter") {
				e.preventDefault();
				if (!isConverting && selectedCount > 0) {
					void startConversion();
				}
				return;
			}

			// Cmd+D / Ctrl+D or Shift+Cmd+S: Download all as ZIP
			if (
				(isMod && !e.shiftKey && e.key.toLowerCase() === "d") ||
				(isMod && e.shiftKey && e.key.toLowerCase() === "s")
			) {
				e.preventDefault();
				if (doneCount > 0) {
					void handleDownloadAllZip();
				}
				return;
			}

			// Shift+Cmd+C: Continue outputs
			if (isMod && e.shiftKey && e.key.toLowerCase() === "c") {
				e.preventDefault();
				if (doneCount > 0) {
					handleContinueOutputs();
				}
				return;
			}

			// Cmd+A / Ctrl+A: Select all items
			if (isMod && !e.shiftKey && e.key.toLowerCase() === "a") {
				e.preventDefault();
				setAllSelection(true);
				return;
			}

			// Delete / Backspace: Remove selected items
			if (e.key === "Delete" || (isMod && e.key === "Backspace")) {
				e.preventDefault();
				setItems((prev) => prev.filter((i) => !i.selected));
				return;
			}

			// Cmd+K / Ctrl+K: Focus target search or format selector
			if (isMod && !e.shiftKey && e.key.toLowerCase() === "k") {
				e.preventDefault();
				const searchInput = document.getElementById(
					"convrtr-table-search",
				) as HTMLInputElement | null;
				if (searchInput) {
					searchInput.focus();
				}
				return;
			}

			// Escape: Cancel ongoing conversion
			if (e.key === "Escape" && isConverting) {
				e.preventDefault();
				cancelConversion();
				return;
			}
		};

		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [fileInputId, isConverting, selectedCount, doneCount]);

	// Compute overall conversion progress percentage across active batch
	const activeConvertingItems = items.filter(
		(item) =>
			item.status === "converting" ||
			item.status === "queued" ||
			item.status === "done",
	);
	const overallProgressRatio =
		activeConvertingItems.length > 0
			? activeConvertingItems.reduce(
					(acc, item) => acc + (item.status === "done" ? 1 : item.ratio),
					0,
				) / activeConvertingItems.length
			: 0;

	// Total saved bytes calculation across completed items
	const doneItemsWithOutput = items.filter(
		(item) => item.status === "done" && item.outputSize !== undefined,
	);
	const totalInputBytes = doneItemsWithOutput.reduce(
		(acc, item) => acc + item.file.size,
		0,
	);
	const totalOutputBytes = doneItemsWithOutput.reduce(
		(acc, item) => acc + (item.outputSize ?? 0),
		0,
	);
	const hasSavings =
		doneItemsWithOutput.length > 0 && totalInputBytes > totalOutputBytes;

	// Copy summary report to clipboard
	const copySummaryReport = async () => {
		const lines = [
			"CONVRTR STUDIO BATCH REPORT",
			"===========================",
			`Total Files: ${items.length}`,
			`Completed: ${doneCount}`,
			`Failed: ${errorCount}`,
			`Input Volume: ${formatBytes(totalInputBytes)}`,
			`Output Volume: ${formatBytes(totalOutputBytes)}`,
			hasSavings
				? `Total Saved: ${formatDelta(totalInputBytes, totalOutputBytes)}`
				: "",
			"",
			"Files:",
			...doneItemsWithOutput.map(
				(item) =>
					`• ${item.file.name} (${item.ext.toUpperCase()}) → ${item.targetExt.toUpperCase()}: ${formatBytes(item.file.size)} → ${formatBytes(item.outputSize ?? 0)}`,
			),
		]
			.filter(Boolean)
			.join("\n");

		try {
			if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(lines);
				setCopiedReport(true);
				setTimeout(() => setCopiedReport(false), 2000);
			}
		} catch {
			// Clipboard API write fallback
		}
	};

	// Displayed items considering search filter, category filter, and sorting
	const displayedItems = useMemo(() => {
		let result = items;

		// Filter by search query
		if (tableSearch.trim()) {
			const q = tableSearch.trim().toLowerCase();
			result = result.filter(
				(item) =>
					item.file.name.toLowerCase().includes(q) ||
					item.ext.toLowerCase().includes(q) ||
					item.targetExt.toLowerCase().includes(q),
			);
		}

		// Filter by status tab
		if (statusFilter === "ready") {
			result = result.filter(
				(item) =>
					item.status === "idle" ||
					item.status === "queued" ||
					item.status === "converting",
			);
		} else if (statusFilter === "done") {
			result = result.filter((item) => item.status === "done");
		} else if (statusFilter === "error") {
			result = result.filter((item) => item.status === "error");
		}

		// Filter by category
		if (categoryFilter !== "all") {
			result = result.filter(
				(item) => categorizeFile(item.ext) === categoryFilter,
			);
		}

		// Sort
		if (sortColumn === "name") {
			result = result.slice().sort((a, b) => {
				const cmp = a.file.name.localeCompare(b.file.name);
				return sortAsc ? cmp : -cmp;
			});
		} else if (sortColumn === "size") {
			result = result.slice().sort((a, b) => {
				const cmp = a.file.size - b.file.size;
				return sortAsc ? cmp : -cmp;
			});
		} else if (sortColumn === "status") {
			result = result.slice().sort((a, b) => {
				const cmp = a.status.localeCompare(b.status);
				return sortAsc ? cmp : -cmp;
			});
		}

		return result;
	}, [items, tableSearch, statusFilter, categoryFilter, sortColumn, sortAsc]);

	const toggleSort = (col: "name" | "size" | "status") => {
		if (sortColumn === col) {
			if (!sortAsc) {
				setSortColumn("default");
				setSortAsc(true);
			} else {
				setSortAsc(false);
			}
		} else {
			setSortColumn(col);
			setSortAsc(true);
		}
	};

	const detectedHardwareCores =
		typeof navigator !== "undefined" && navigator.hardwareConcurrency
			? navigator.hardwareConcurrency
			: 4;

	return (
		<div
			className="flex flex-col gap-6 w-full max-w-full min-w-0"
			data-testid="master-converter"
		>
			{/* Preview Modal */}
			{activePreviewItem && (
				<ImagePreviewModal
					item={activePreviewItem}
					onClose={() => setActivePreviewItem(null)}
					onSave={() => handleSaveRow(activePreviewItem)}
				/>
			)}

			{/* Top Error Alert */}
			{topError && (
				<ErrorPanel
					code={topError.code}
					detail={topError.detail}
					report={topError.report}
				/>
			)}

			{/* Configured Instant Preset Banner */}
			{configuredPreset && (
				<section
					data-testid="configured-preset-banner"
					className="relative flex flex-col md:flex-row items-start md:items-center justify-between gap-4 border p-4 transition-all"
					style={{
						borderColor: "var(--accent)",
						borderRadius: "var(--radius)",
						background: "var(--surface)",
					}}
				>
					<div className="flex items-center gap-3">
						<div className="relative flex h-3 w-3 shrink-0 items-center justify-center">
							<span
								className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75"
								style={{ background: "var(--accent)" }}
							/>
							<span
								className="relative inline-flex h-2 w-2 rounded-full"
								style={{ background: "var(--accent)" }}
							/>
						</div>

						<div className="flex flex-col gap-1">
							<div className="flex flex-wrap items-center gap-2">
								<span
									className="mono text-[10px] tracking-[0.08em]"
									style={{ color: "var(--accent)" }}
								>
									[ INSTANT STUDIO CONFIGURATION ]
								</span>
								<div
									className="mono inline-flex items-center gap-1.5 px-2 py-0.5 text-[12px] font-semibold"
									style={{
										background: "var(--ground)",
										border: "1px solid var(--rule-strong)",
										borderRadius: "var(--radius)",
										color: "var(--ink)",
									}}
								>
									<span>{configuredPreset.from}</span>
									<span style={{ color: "var(--accent)" }}>➔</span>
									<span>{configuredPreset.to}</span>
								</div>
							</div>
							<p
								className="text-[12px] m-0"
								style={{ color: "var(--ink-muted)" }}
							>
								Preset active from individual converter. Dropped files matching{" "}
								<strong className="text-[var(--ink)] font-semibold">
									{configuredPreset.from}
								</strong>{" "}
								will automatically default to{" "}
								<strong className="text-[var(--accent)] font-semibold">
									{configuredPreset.to}
								</strong>
								.
							</p>
						</div>
					</div>

					<div className="flex items-center gap-2 self-end md:self-center shrink-0">
						{canReverse && (
							<button
								type="button"
								onClick={handleSwapPreset}
								className="mono inline-flex items-center gap-1.5 border px-2.5 py-1 text-[11px] transition-colors hover:border-[var(--ink)]"
								style={{
									borderColor: "var(--rule)",
									borderRadius: "var(--radius)",
									background: "var(--ground)",
									color: "var(--ink)",
									cursor: "pointer",
								}}
								title={`Swap conversion to ${configuredPreset.to} → ${configuredPreset.from}`}
							>
								<span>⇄</span>
								<span>
									REVERSE ({configuredPreset.to} → {configuredPreset.from})
								</span>
							</button>
						)}
						<button
							type="button"
							onClick={handleResetPreset}
							className="mono inline-flex items-center gap-1 border px-2.5 py-1 text-[11px] transition-colors hover:border-[var(--ink)]"
							style={{
								borderColor: "var(--rule)",
								borderRadius: "var(--radius)",
								background: "transparent",
								color: "var(--ink-muted)",
								cursor: "pointer",
							}}
						>
							<span>✕</span>
							<span>RESET TO UNIVERSAL</span>
						</button>
					</div>
				</section>
			)}

			{/* Heavy Download Gate */}
			{showHeavyGate && heavyTool && (
				<HeavyDownloadGate
					megabytes={heavyTool.heavyDownloadMb ?? 31}
					formatLabel={heavyTool.accept.ext.join(", ").toUpperCase()}
					onAccept={acceptHeavyDownload}
				/>
			)}

			{/* Empty State / Initial Drop Zone with Blueprint Aesthetics */}
			{items.length === 0 && (
				// biome-ignore lint/a11y/useSemanticElements: drop zone needs drag-and-drop handlers and a nested file input, which a native <button> can't host.
				<div
					data-testid="drop-field"
					data-active={dropActive}
					role="button"
					tabIndex={0}
					onDragOver={(e) => {
						e.preventDefault();
						setDropActive(true);
					}}
					onDragLeave={() => setDropActive(false)}
					onDrop={(e) => {
						e.preventDefault();
						setDropActive(false);
						if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
							handleFiles(Array.from(e.dataTransfer.files));
						} else {
							const uri =
								e.dataTransfer.getData("text/uri-list") ||
								e.dataTransfer.getData("URL");
							if (uri) {
								window.dispatchEvent(
									new CustomEvent("convrtr:fetch-url", {
										detail: { url: uri },
									}),
								);
							}
						}
					}}
					onClick={() => {
						document.getElementById(fileInputId)?.click();
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							document.getElementById(fileInputId)?.click();
						}
					}}
					className="mono relative flex flex-col items-center gap-4 border border-dashed p-8 sm:p-12 text-center transition-all w-full max-w-full min-w-0 rounded-2xl"
					style={{
						borderColor: dropActive ? "var(--accent)" : "var(--rule)",
						background: dropActive ? "var(--surface)" : "var(--surface)",
						cursor: "pointer",
					}}
				>
					{/* Engine Overline Pill */}
					<div
						className="inline-flex items-center gap-2 px-3 py-1 rounded-full border text-[11px] mono"
						style={{
							borderColor: "var(--rule-subtle)",
							background: "var(--ground)",
						}}
					>
						<span
							className="w-1.5 h-1.5 rounded-full"
							style={{ background: "var(--accent)" }}
						/>
						<span
							style={{ color: "var(--accent)" }}
							className="font-semibold tracking-wide uppercase text-[10px]"
						>
							CONVERSION ENGINE
						</span>
					</div>

					{/* Center Modern Upload Icon */}
					<div
						className="w-14 h-14 rounded-full flex items-center justify-center border transition-all"
						style={{
							background: "var(--ground)",
							borderColor: dropActive ? "var(--accent)" : "var(--rule)",
							color: dropActive ? "var(--accent)" : "var(--ink)",
						}}
					>
						<svg
							width="24"
							height="24"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
							<polyline points="17 8 12 3 7 8" />
							<line x1="12" y1="3" x2="12" y2="15" />
						</svg>
					</div>

					{configuredPreset && (
						<div
							className="mono inline-flex items-center gap-2 px-3.5 py-1 text-[11px] rounded-full border"
							style={{
								borderColor: "var(--accent)",
								background: "var(--ground)",
								color: "var(--accent)",
							}}
						>
							<span className="font-semibold">INSTANT DEFAULT:</span>
							<span className="font-bold text-[var(--ink)]">
								{configuredPreset.from} → {configuredPreset.to}
							</span>
						</div>
					)}

					<div className="flex flex-col gap-1 items-center">
						<span className="text-[15px] font-semibold tracking-tight text-[var(--ink)]">
							DROP FILES HERE TO CONVERT
						</span>
						<span className="text-[12px] text-[var(--ink-muted)]">
							{configuredPreset
								? `Drop your ${configuredPreset.from} files to convert instantly to ${configuredPreset.to}, or click to browse`
								: "Drop files of any type, or click to browse from device"}
						</span>
					</div>

					{/* Supported Category Chips */}
					<div className="flex flex-col gap-2 pt-1">
						<div className="flex flex-wrap justify-center gap-2">
							{POPULAR_CATEGORIES.map((cat) => (
								<div
									key={cat.label}
									className="flex items-center gap-1.5 border px-3 py-1 rounded-full text-[10px] mono"
									style={{
										borderColor: "var(--rule-subtle)",
										background: "var(--ground)",
									}}
								>
									<span
										className="font-semibold"
										style={{ color: "var(--accent)" }}
									>
										{cat.label}:
									</span>
									<span style={{ color: "var(--ink-muted)" }}>
										{cat.formats.join(" · ")}
									</span>
								</div>
							))}
						</div>
					</div>

					{/* Security & Architecture Badge */}
					<div
						className="flex items-center gap-2 border px-3.5 py-1 mt-1 rounded-full"
						style={{
							borderColor: "var(--rule-subtle)",
							background: "var(--ground)",
						}}
					>
						<span
							className="w-1.5 h-1.5 rounded-full"
							style={{ background: "var(--accent)" }}
						/>
						<span
							className="mono text-[10px]"
							style={{ color: "var(--ink-muted)" }}
						>
							100% PRIVATE · CLIENT-SIDE WASM · ZERO SERVER UPLOADS
						</span>
					</div>

					<input
						id={fileInputId}
						type="file"
						multiple
						hidden
						accept={[
							...ALL_ACCEPTS.mime,
							...ALL_ACCEPTS.ext.map((e) => `.${e}`),
						].join(",")}
						onChange={(e) => {
							if (e.target.files) {
								handleFiles(Array.from(e.target.files));
							}
						}}
					/>
				</div>
			)}

			{/* Chrome Extension Companion Callout for empty state */}
			{items.length === 0 && showExtensionCallout && (
				<div
					data-testid="master-extension-callout"
					className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border p-3.5"
					style={{
						borderColor: "var(--rule)",
						borderRadius: "var(--radius)",
						background: "var(--surface)",
					}}
				>
					<div className="flex items-center gap-3">
						<span
							className="mono text-[10px] tracking-[0.08em] px-2 py-0.5"
							style={{
								background: "var(--ground)",
								border: "1px solid var(--rule-strong)",
								borderRadius: "var(--radius)",
								color: "var(--accent)",
							}}
						>
							CHROME EXTENSION
						</span>
						<p
							className="text-[12px] m-0"
							style={{ color: "var(--ink-muted)" }}
						>
							Convert files directly inside your browser Side Panel or
							right-click context menu.
						</p>
					</div>
					<div className="flex items-center gap-2 shrink-0">
						<a
							href={CHROME_EXTENSION_URL}
							target="_blank"
							rel="noopener noreferrer"
							className="mono text-[11px] font-semibold px-3 py-1 border transition-colors inline-flex items-center gap-1.5"
							style={{
								borderColor: "var(--accent)",
								borderRadius: "var(--radius-pill)",
								background: "var(--ground)",
								color: "var(--accent)",
								textDecoration: "none",
							}}
						>
							<span>INSTALL EXTENSION</span>
							<span>↗</span>
						</a>
						<a
							href="/extension"
							className="mono text-[11px] px-3 py-1 border transition-colors inline-flex items-center gap-1.5"
							style={{
								borderColor: "var(--rule)",
								borderRadius: "var(--radius-pill)",
								background: "transparent",
								color: "var(--ink-muted)",
								textDecoration: "none",
							}}
						>
							<span>SPECS</span>
							<span>➔</span>
						</a>
					</div>
				</div>
			)}

			{/* Active Studio Workspace */}
			{items.length > 0 && (
				<div className="flex flex-col gap-4 w-full max-w-full min-w-0">
					{/* High-Density Cockpit Telemetry Strip */}
					<div
						className="relative flex flex-wrap items-center justify-between gap-3 border px-4 py-3 w-full max-w-full min-w-0 rounded-2xl"
						style={{
							borderColor: "var(--rule-subtle)",
							background: "var(--surface)",
						}}
					>
						{/* Left telemetry items */}
						<div className="flex flex-wrap items-center gap-2.5">
							<div
								className="flex items-center gap-2 border px-3 py-1 rounded-full text-[11px] mono"
								style={{
									borderColor: "var(--rule-subtle)",
									background: "var(--ground)",
								}}
							>
								<span
									className="w-2 h-2 rounded-full"
									style={{ background: "var(--accent)" }}
								/>
								<span className="font-semibold" style={{ color: "var(--ink)" }}>
									QUEUE: {totalCount} {totalCount === 1 ? "FILE" : "FILES"}
								</span>
								<span style={{ color: "var(--ink-muted)" }}>
									({formatBytes(items.reduce((s, i) => s + i.file.size, 0))})
								</span>
							</div>

							{/* Formats distribution pills */}
							<div className="flex flex-wrap items-center gap-1.5">
								{formatBreakdown.slice(0, 4).map(([fmt, count]) => (
									<span
										key={fmt}
										className="mono border px-2.5 py-1 text-[10px] rounded-full"
										style={{
											borderColor: "var(--rule-subtle)",
											color: "var(--ink)",
											background: "var(--ground)",
										}}
									>
										{fmt} × {count}
									</span>
								))}
								{formatBreakdown.length > 4 && (
									<span
										className="mono text-[10px] px-2"
										style={{ color: "var(--ink-muted)" }}
									>
										+{formatBreakdown.length - 4} more
									</span>
								)}
							</div>
						</div>

						{/* Right telemetry: Concurrency & privacy */}
						<div className="flex items-center gap-2">
							<span
								className="mono text-[10px] px-2.5 py-1 rounded-full border"
								style={{
									color: "var(--ink-muted)",
									borderColor: "var(--rule-subtle)",
									background: "var(--ground)",
								}}
							>
								{detectedHardwareCores} CORES · 100% IN-BROWSER
							</span>
						</div>
					</div>

					{/* Overall Batch Progress Indicator during conversion */}
					{isConverting && (
						<div
							className="flex flex-col gap-2 border p-4"
							style={{
								borderColor: "var(--accent)",
								borderRadius: "var(--radius)",
								background: "var(--surface)",
								position: "relative",
								overflow: "hidden",
							}}
						>
							{/* Light-trail warp behind the readout: the heavy lifting
						    is WebAssembly running on this device, drawn as motion.
						    Hidden from assistive tech; the readout below stays the
						    source of truth for state. */}
							<div
								aria-hidden="true"
								style={{
									position: "absolute",
									inset: 0,
									opacity: 0.45,
									pointerEvents: "none",
								}}
							>
								<ConversionWarp />
							</div>
							<div
								className="flex justify-between items-center"
								style={{ position: "relative" }}
							>
								<div className="flex items-center gap-2">
									<span
										style={{
											width: "var(--space-base)",
											height: "var(--space-base)",
											borderRadius: "50%",
											background: "var(--accent)",
											display: "inline-block",
										}}
									/>
									<span
										className="mono text-[12px] font-medium"
										style={{ color: "var(--accent)" }}
									>
										BATCH CONVERSION IN PROGRESS
									</span>
								</div>
								<span
									className="mono text-[12px]"
									style={{ color: "var(--ink)" }}
								>
									{formatPercent(overallProgressRatio)} ·{" "}
									{formatDuration(elapsedSeconds)} ELAPSED
								</span>
							</div>

							<div
								className="h-1.5 w-full overflow-hidden"
								style={{ background: "var(--ground)", position: "relative" }}
							>
								<div
									className="h-full transition-all duration-150"
									style={{
										width: `${overallProgressRatio * 100}%`,
										background: "var(--accent)",
									}}
								/>
							</div>
						</div>
					)}

					{/* Chained continuation notice banner */}
					{chainedNotice && (
						<div
							className="flex flex-wrap items-center justify-between gap-3 border px-4 py-3"
							style={{
								borderColor: "var(--accent)",
								borderRadius: "var(--radius)",
								background: "var(--surface)",
							}}
						>
							<div className="flex items-center gap-2">
								<span
									className="mono text-[12px] font-medium"
									style={{ color: "var(--accent)" }}
								>
									✓ CONTINUATION READY
								</span>
								<span
									className="mono text-[12px]"
									style={{ color: "var(--ink-muted)" }}
								>
									· {chainedNotice}
								</span>
							</div>

							<div className="flex items-center gap-2">
								{doneCount > 0 && (
									<button
										type="button"
										onClick={pruneCompleted}
										className="mono border px-2.5 py-0.5 text-[11px]"
										style={{
											borderColor: "var(--rule-strong)",
											borderRadius: "var(--radius-pill)",
											background: "var(--ground)",
											color: "var(--ink)",
											cursor: "pointer",
										}}
									>
										PRUNE COMPLETED ({doneCount})
									</button>
								)}
								<button
									type="button"
									onClick={() => setChainedNotice(null)}
									className="mono px-1.5 py-0.5 text-[11px]"
									style={{
										color: "var(--ink-muted)",
										background: "transparent",
										cursor: "pointer",
									}}
								>
									✕
								</button>
							</div>
						</div>
					)}

					{/* Total Savings Callout Banner when finished */}
					{!isConverting && doneCount > 0 && (
						<div
							className="flex flex-wrap items-center justify-between gap-3 border px-4 py-3"
							style={{
								borderColor: "var(--accent)",
								borderRadius: "var(--radius)",
								background: "var(--surface)",
							}}
						>
							<div className="flex items-center gap-2">
								<span
									className="mono text-[12px] font-medium"
									style={{ color: "var(--accent)" }}
								>
									✓ BATCH OPTIMIZATION COMPLETE
								</span>
								<span
									className="mono text-[12px]"
									style={{ color: "var(--ink-muted)" }}
								>
									· Processed {formatBytes(totalInputBytes)} down to{" "}
									{formatBytes(totalOutputBytes)}
								</span>
							</div>

							<div className="flex items-center gap-2">
								<button
									type="button"
									onClick={copySummaryReport}
									className="mono border px-2.5 py-0.5 text-[11px]"
									style={{
										borderColor: "var(--rule-strong)",
										borderRadius: "var(--radius-pill)",
										background: "var(--ground)",
										color: copiedReport ? "var(--accent)" : "var(--ink)",
										cursor: "pointer",
									}}
								>
									{copiedReport ? "COPIED ✓" : "COPY REPORT"}
								</button>
								{hasSavings && (
									<span
										className="mono text-[12px] font-medium px-2 py-0.5"
										style={{
											background: "var(--accent)",
											color: "var(--ground)",
											borderRadius: "var(--radius-pill)",
										}}
									>
										SAVED {formatDelta(totalInputBytes, totalOutputBytes)}
									</span>
								)}
							</div>
						</div>
					)}

					{/* Controls & Customization Bar */}
					<div
						className="flex flex-col gap-3.5 border p-4 w-full max-w-full min-w-0 rounded-2xl"
						style={{
							borderColor: "var(--rule-subtle)",
							background: "var(--surface)",
						}}
					>
						{/* Top row: Selection count and quick selection actions */}
						<div className="flex flex-wrap items-center justify-between gap-3">
							<div className="flex flex-wrap items-center gap-2.5">
								<span className="mono text-[12px] font-semibold text-[var(--ink)]">
									{selectedCount} of {totalCount} selected
								</span>
								{selectedCount > 0 && (
									<span
										className="mono text-[11px]"
										style={{ color: "var(--ink-muted)" }}
									>
										({formatBytes(selectedBytes)})
									</span>
								)}
								{/* biome-ignore lint/a11y/useSemanticElements: Segmented button group container */}
								<div
									className="m3-segmented"
									role="group"
									aria-label="Batch selection controls"
								>
									<button
										type="button"
										onClick={() => setAllSelection(true)}
										className="m3-segmented-btn"
									>
										SELECT ALL
									</button>
									<button
										type="button"
										onClick={() => setAllSelection(false)}
										className="m3-segmented-btn"
									>
										DESELECT
									</button>
									<button
										type="button"
										onClick={invertSelection}
										className="m3-segmented-btn"
									>
										INVERT
									</button>
								</div>
								{totalCount > selectedCount && (
									<button
										type="button"
										onClick={removeUnselected}
										className="mono border px-2.5 py-1 text-[10px] rounded-full transition-colors cursor-pointer"
										style={{
											borderColor: "var(--rule-subtle)",
											color: "var(--ink-muted)",
											background: "var(--ground)",
										}}
									>
										PRUNE UNCHECKED
									</button>
								)}
								{doneCount > 0 && (
									<button
										type="button"
										onClick={() => {
											setItems((prev) =>
												prev.map((item) => ({
													...item,
													selected: item.status === "done",
												})),
											);
										}}
										className="mono border px-2.5 py-1 text-[10px] rounded-full transition-colors cursor-pointer"
										style={{
											borderColor: "var(--rule-subtle)",
											color: "var(--ink)",
											background: "var(--ground)",
										}}
										title="Select only completed files"
									>
										DONE ({doneCount})
									</button>
								)}
								{doneCount > 0 && (
									<button
										type="button"
										onClick={pruneCompleted}
										className="mono border px-2.5 py-1 text-[10px] rounded-full transition-colors cursor-pointer"
										style={{
											borderColor: "var(--rule-subtle)",
											color: "var(--accent)",
											background: "var(--ground)",
										}}
									>
										PRUNE COMPLETED
									</button>
								)}
								{doneCount > 0 && (
									<button
										type="button"
										onClick={() => handleContinueOutputs()}
										className="mono border px-3 py-1 text-[11px] font-semibold transition-all hover:bg-[var(--accent)] hover:text-[var(--ground)] inline-flex items-center gap-1.5 rounded-full"
										style={{
											borderColor: "var(--accent)",
											color: "var(--accent)",
											background: "transparent",
											cursor: "pointer",
										}}
										title="Stage completed outputs for another conversion (Shift+Cmd+C)"
									>
										<span>
											CONTINUE WITH OUTPUTS (
											{selectedDoneItems.length > 0
												? selectedDoneItems.length
												: doneItems.length}
											) →
										</span>
										<span className="opacity-75 text-[9px] tracking-wider font-sans">
											⇧⌘C
										</span>
									</button>
								)}
								{canMergePdfs && (
									<button
										type="button"
										data-testid="merge-selected-pdfs-btn"
										onClick={handleMergePdfs}
										disabled={isConverting}
										className="mono border px-3 py-1 text-[11px] font-semibold transition-all hover:bg-[var(--accent)] hover:text-[var(--ground)] inline-flex items-center gap-1 rounded-full"
										style={{
											borderColor: "var(--accent)",
											color: "var(--accent)",
											background: "transparent",
											cursor: "pointer",
										}}
									>
										<span>MERGE {selectedPdfs.length} PDFS</span>
									</button>
								)}
							</div>

							{/* Add More Files Button */}
							<div className="flex items-center gap-2">
								<button
									type="button"
									onClick={() => addMoreInputRef.current?.click()}
									className="mono border px-3.5 py-1 text-[12px] font-medium rounded-full cursor-pointer transition-colors"
									style={{
										borderColor: "var(--rule-strong)",
										color: "var(--ink)",
										background: "var(--ground)",
									}}
								>
									+ ADD FILES
								</button>
								<input
									ref={addMoreInputRef}
									id={addMoreInputId}
									type="file"
									multiple
									hidden
									accept={[
										...ALL_ACCEPTS.mime,
										...ALL_ACCEPTS.ext.map((e) => `.${e}`),
									].join(",")}
									onChange={(e) => {
										if (e.target.files) {
											handleFiles(Array.from(e.target.files));
										}
									}}
								/>
							</div>
						</div>

						{/* Bottom row: Global Target Selector, Quick Target Shortcuts & Quality Preset */}
						<div
							className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t"
							style={{ borderColor: "var(--rule-subtle)" }}
						>
							<div className="flex flex-wrap items-center gap-3">
								<div className="flex items-center gap-2">
									<label
										htmlFor="global-target-select"
										className="mono text-[12px]"
										style={{ color: "var(--ink-muted)" }}
									>
										CONVERT SELECTED TO:
									</label>
									{configuredPreset && (
										<span
											data-testid="controls-preset-pill"
											className="mono border px-2.5 py-0.5 text-[10px] rounded-full"
											style={{
												borderColor: "var(--accent)",
												color: "var(--accent)",
												background: "var(--ground)",
											}}
										>
											PRESET: {configuredPreset.from} → {configuredPreset.to}
										</span>
									)}
									<select
										id="global-target-select"
										value={globalTarget}
										onChange={(e) => applyGlobalTarget(e.target.value)}
										className="mono border px-2.5 py-1 text-[12px] rounded-lg cursor-pointer"
										style={{
											borderColor: "var(--rule-strong)",
											background: "var(--ground)",
											color: "var(--ink)",
										}}
									>
										<option value="">Choose target...</option>
										{commonTargets.length > 0 && (
											<optgroup label="Compatible with all selected">
												{commonTargets.map((ext) => (
													<option key={ext} value={ext}>
														{ext.toUpperCase()} (all {selectedCount})
													</option>
												))}
											</optgroup>
										)}
										{allAvailableTargets.length > commonTargets.length && (
											<optgroup label="Other available formats">
												{allAvailableTargets
													.filter((ext) => !commonTargets.includes(ext))
													.map((ext) => (
														<option key={ext} value={ext}>
															{ext.toUpperCase()}
														</option>
													))}
											</optgroup>
										)}
									</select>
								</div>

								{/* One-click common target shortcuts as M3 Suggestion Chips */}
								{commonTargets.length > 0 && (
									<div className="flex flex-wrap items-center gap-1.5">
										<span
											className="mono text-[11px]"
											style={{ color: "var(--ink-muted)" }}
										>
											QUICK:
										</span>
										{commonTargets.slice(0, 5).map((target) => (
											<button
												key={target}
												type="button"
												onClick={() => applyGlobalTarget(target)}
												className={`m3-chip ${globalTarget === target ? "m3-chip-active" : ""}`}
											>
												→ {target.toUpperCase()}
											</button>
										))}
									</div>
								)}
							</div>

							{/* Quality Preset */}
							<div className="flex items-center gap-2">
								<label
									htmlFor="quality-preset-select"
									className="mono text-[12px]"
									style={{ color: "var(--ink-muted)" }}
								>
									PRESET:
								</label>
								<select
									id="quality-preset-select"
									value={qualityPreset}
									onChange={(e) =>
										setQualityPreset(e.target.value as QualityPreset)
									}
									className="mono border px-2.5 py-1 text-[12px] rounded-lg cursor-pointer"
									style={{
										borderColor: "var(--rule-strong)",
										background: "var(--ground)",
										color: "var(--ink)",
									}}
								>
									{QUALITY_PRESETS.map((preset) => (
										<option key={preset} value={preset}>
											{preset.toUpperCase()}
										</option>
									))}
								</select>
							</div>
						</div>
					</div>

					{/* Search, Status Tabs & Category Filter Bar */}
					<div
						className="flex flex-col gap-2.5 border p-3.5 w-full max-w-full min-w-0 rounded-2xl"
						style={{
							borderColor: "var(--rule-subtle)",
							background: "var(--surface)",
						}}
					>
						{/* Top row: Status Tabs & Search Input */}
						<div className="flex flex-wrap items-center justify-between gap-3">
							{/* Status Filter Tabs */}
							<div className="flex items-center gap-1">
								<button
									type="button"
									onClick={() => setStatusFilter("all")}
									className="mono px-2 py-1 text-[11px]"
									style={{
										background:
											statusFilter === "all" ? "var(--ground)" : "transparent",
										color:
											statusFilter === "all"
												? "var(--ink)"
												: "var(--ink-muted)",
										borderWidth: "var(--rule-width)",
										borderStyle: "solid",
										borderColor:
											statusFilter === "all"
												? "var(--rule-strong)"
												: "transparent",
										borderRadius: "var(--radius)",
										cursor: "pointer",
									}}
								>
									ALL ({items.length})
								</button>
								<button
									type="button"
									onClick={() => setStatusFilter("ready")}
									className="mono px-2 py-1 text-[11px]"
									style={{
										background:
											statusFilter === "ready"
												? "var(--ground)"
												: "transparent",
										color:
											statusFilter === "ready"
												? "var(--ink)"
												: "var(--ink-muted)",
										borderWidth: "var(--rule-width)",
										borderStyle: "solid",
										borderColor:
											statusFilter === "ready"
												? "var(--rule-strong)"
												: "transparent",
										borderRadius: "var(--radius)",
										cursor: "pointer",
									}}
								>
									READY ({readyCount})
								</button>
								{doneCount > 0 && (
									<button
										type="button"
										onClick={() => setStatusFilter("done")}
										className="mono px-2 py-1 text-[11px]"
										style={{
											background:
												statusFilter === "done"
													? "var(--ground)"
													: "transparent",
											color:
												statusFilter === "done"
													? "var(--accent)"
													: "var(--ink-muted)",
											borderWidth: "var(--rule-width)",
											borderStyle: "solid",
											borderColor:
												statusFilter === "done"
													? "var(--accent)"
													: "transparent",
											borderRadius: "var(--radius)",
											cursor: "pointer",
										}}
									>
										DONE ({doneCount})
									</button>
								)}
								{errorCount > 0 && (
									<button
										type="button"
										onClick={() => setStatusFilter("error")}
										className="mono px-2 py-1 text-[11px]"
										style={{
											background:
												statusFilter === "error"
													? "var(--ground)"
													: "transparent",
											color:
												statusFilter === "error"
													? "var(--rule-strong)"
													: "var(--ink-muted)",
											borderWidth: "var(--rule-width)",
											borderStyle: "solid",
											borderColor:
												statusFilter === "error"
													? "var(--rule-strong)"
													: "transparent",
											borderRadius: "var(--radius)",
											cursor: "pointer",
										}}
									>
										ERRORS ({errorCount})
									</button>
								)}
							</div>

							{/* Search Input & Pipeline Telemetry */}
							<div className="flex items-center gap-2">
								{chainedCount > 0 && (
									<span
										data-testid="pipeline-telemetry-badge"
										className="mono border px-2 py-0.5 text-[10px] tracking-[0.04em]"
										title="Chained transformation workflow active"
										style={{
											borderColor: "var(--accent)",
											borderRadius: "var(--radius)",
											color: "var(--accent)",
											background: "var(--surface)",
										}}
									>
										PIPELINE: {chainedCount} CHAINED · DEPTH: {maxChainStep}{" "}
										{maxChainStep === 1 ? "STEP" : "STEPS"}
									</span>
								)}
								<input
									type="search"
									placeholder="Filter files..."
									value={tableSearch}
									onChange={(e) => setTableSearch(e.target.value)}
									aria-label="Filter batch files table"
									className="mono border px-2 py-1 text-[12px] w-full max-w-xs min-w-0"
									style={{
										borderColor: "var(--rule)",
										borderRadius: "var(--radius)",
										background: "var(--ground)",
										color: "var(--ink)",
										outline: "none",
									}}
								/>
								{tableSearch && (
									<button
										type="button"
										onClick={() => setTableSearch("")}
										className="mono text-[11px]"
										style={{ color: "var(--accent)", cursor: "pointer" }}
									>
										CLEAR
									</button>
								)}
							</div>
						</div>

						{/* Bottom row: Category Filter Pills if more than 1 category exists */}
						{availableCategories.length > 1 && (
							<div
								className="flex flex-wrap items-center gap-1.5 pt-2 border-t"
								style={{ borderColor: "var(--rule)" }}
							>
								<span
									className="mono text-[10px]"
									style={{ color: "var(--ink-muted)" }}
								>
									KIND:
								</span>
								<button
									type="button"
									onClick={() => setCategoryFilter("all")}
									className="mono px-2 py-0.5 text-[10px]"
									style={{
										background:
											categoryFilter === "all"
												? "var(--ground)"
												: "transparent",
										color:
											categoryFilter === "all"
												? "var(--ink)"
												: "var(--ink-muted)",
										borderWidth: "var(--rule-width)",
										borderStyle: "solid",
										borderColor:
											categoryFilter === "all"
												? "var(--rule-strong)"
												: "transparent",
										borderRadius: "var(--radius-pill)",
										cursor: "pointer",
									}}
								>
									ALL TYPES
								</button>
								{availableCategories.map((cat) => (
									<button
										key={cat}
										type="button"
										onClick={() => setCategoryFilter(cat)}
										className="mono px-2 py-0.5 text-[10px]"
										style={{
											background:
												categoryFilter === cat
													? "var(--ground)"
													: "transparent",
											color:
												categoryFilter === cat
													? "var(--accent)"
													: "var(--ink-muted)",
											borderWidth: "var(--rule-width)",
											borderStyle: "solid",
											borderColor:
												categoryFilter === cat
													? "var(--accent)"
													: "transparent",
											borderRadius: "var(--radius-pill)",
											cursor: "pointer",
										}}
									>
										{cat.toUpperCase()} (
										{items.filter((i) => categorizeFile(i.ext) === cat).length})
									</button>
								))}
							</div>
						)}
					</div>

					{/* File List Table */}
					<div
						className="w-full max-w-full min-w-0 overflow-x-auto border rounded-2xl shadow-sm"
						style={{
							borderColor: "var(--rule-subtle)",
							background: "var(--surface)",
						}}
					>
						<table
							className="mono min-w-full w-full border-collapse text-[12px]"
							style={{
								borderColor: "var(--rule-subtle)",
								minWidth: `${TABLE_MIN_WIDTH}px`,
							}}
						>
							<caption className="sr-only">
								Master conversion file table
							</caption>
							<thead>
								<tr>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-center font-normal"
										style={cellStyle}
									>
										<input
											type="checkbox"
											checked={totalCount > 0 && selectedCount === totalCount}
											aria-label="Select or deselect all files"
											onChange={(e) => setAllSelection(e.target.checked)}
											className="cursor-pointer"
										/>
									</th>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-left font-normal cursor-pointer"
										style={{ ...cellStyle, color: "var(--ink-muted)" }}
										onClick={() => toggleSort("name")}
									>
										FILE {sortColumn === "name" ? (sortAsc ? "↑" : "↓") : ""}
									</th>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-right font-normal cursor-pointer"
										style={{ ...cellStyle, color: "var(--ink-muted)" }}
										onClick={() => toggleSort("size")}
									>
										IN {sortColumn === "size" ? (sortAsc ? "↑" : "↓") : ""}
									</th>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-center font-normal"
										style={{ ...cellStyle, color: "var(--ink-muted)" }}
									>
										CONVERT TO
									</th>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-right font-normal"
										style={{ ...cellStyle, color: "var(--ink-muted)" }}
									>
										OUT
									</th>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-right font-normal"
										style={{ ...cellStyle, color: "var(--ink-muted)" }}
									>
										DELTA
									</th>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-left font-normal cursor-pointer"
										style={{ ...cellStyle, color: "var(--ink-muted)" }}
										onClick={() => toggleSort("status")}
									>
										STATUS{" "}
										{sortColumn === "status" ? (sortAsc ? "↑" : "↓") : ""}
									</th>
									<th
										scope="col"
										className="border-b px-3 py-2.5 text-right font-normal"
										style={{ ...cellStyle, color: "var(--ink-muted)" }}
									>
										<span className="sr-only">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{displayedItems.map((item) => {
									const availableTargets = getAvailableTargetFormatsForFile(
										item.file,
									);
									const isConvertingRow = item.status === "converting";
									const isDoneRow = item.status === "done";
									const isErrorRow = item.status === "error";
									const category = categorizeFile(item.ext);

									return (
										<Fragment key={item.id}>
											<tr
												data-testid="converter-item-row"
												data-selected={item.selected}
												data-status={item.status}
												style={{
													background: item.selected
														? "transparent"
														: "var(--surface)",
													opacity: item.selected ? 1 : 0.6,
												}}
											>
												{/* Selection Checkbox */}
												<td
													className="border-b px-3 py-2 text-center"
													style={cellStyle}
												>
													<input
														type="checkbox"
														checked={item.selected}
														aria-label={`Select ${item.file.name}`}
														onChange={() => toggleItemSelection(item.id)}
														className="cursor-pointer"
													/>
												</td>

												{/* File Name, Category Glyph & Micro-Thumbnail */}
												<td
													className="border-b px-3 py-2 text-left"
													style={cellStyle}
												>
													<div className="flex items-center gap-2">
														<CategoryGlyph category={category} />
														<ImageMicroThumbnail file={item.file} />
														<span className="truncate max-w-xs">
															{item.file.name}
														</span>
														<span
															className="border px-2 py-0.5 text-[10px] rounded-full"
															style={{
																borderColor: "var(--rule-subtle)",
																background: "var(--ground)",
																color: "var(--ink-muted)",
															}}
														>
															{item.ext ? item.ext.toUpperCase() : "UNKNOWN"}
														</span>
														{item.lineage && (
															<span
																data-testid={`lineage-badge-${item.id}`}
																className="mono border px-2 py-0.5 text-[9px] tracking-[0.03em] whitespace-nowrap rounded-full"
																title={`Chained from ${item.lineage.parentName}`}
																style={{
																	borderColor: "var(--accent)",
																	color: "var(--accent)",
																	background: "var(--ground)",
																}}
															>
																STEP {item.lineage.step} · FROM{" "}
																{item.lineage.parentName}
															</span>
														)}
													</div>
												</td>

												{/* Input File Size */}
												<td
													className="border-b px-3 py-2 text-right"
													style={cellStyle}
												>
													{formatBytes(item.file.size)}
												</td>

												{/* Target Format Selector Per File */}
												<td
													className="border-b px-3 py-2 text-center"
													style={cellStyle}
												>
													<div className="flex items-center justify-center gap-1">
														{availableTargets.length > 0 ? (
															<select
																value={item.targetId ?? item.targetExt}
																disabled={isConverting}
																aria-label={`Target format for ${item.file.name}`}
																onChange={(e) =>
																	changeItemTarget(item.id, e.target.value)
																}
																className="mono border px-2 py-1 text-[11px] rounded-lg"
																style={{
																	borderColor: "var(--rule-subtle)",
																	background: "var(--ground)",
																	color: "var(--ink)",
																}}
															>
																{availableTargets.map((t) => (
																	<option key={t.id} value={t.id}>
																		→ {t.label}
																	</option>
																))}
															</select>
														) : (
															<span
																className="text-[11px]"
																style={{ color: "var(--ink-muted)" }}
															>
																NO CONVERSION
															</span>
														)}
														{item.tool?.quality?.advanced &&
															item.tool.quality.advanced.length > 0 && (
																<button
																	type="button"
																	id={`${item.id}-params-toggle-btn`}
																	data-testid={`toggle-config-${item.id}`}
																	onClick={() => toggleItemConfig(item.id)}
																	className="mono border px-2 py-0.5 text-[10px] rounded-full"
																	style={{
																		borderColor: item.isConfigOpen
																			? "var(--accent)"
																			: "var(--rule-subtle)",
																		color: item.isConfigOpen
																			? "var(--accent)"
																			: "var(--ink-muted)",
																		background: item.isConfigOpen
																			? "var(--surface)"
																			: "transparent",
																		cursor: "pointer",
																	}}
																	aria-label={
																		item.isConfigOpen
																			? "Close parameters (PARAMS)"
																			: "Configure parameters (PARAMS)"
																	}
																	aria-expanded={Boolean(item.isConfigOpen)}
																	title="Configure advanced parameters for this file"
																>
																	<span aria-hidden="true">
																		{item.isConfigOpen ? "▲" : "▼"}
																	</span>
																	<span className="sr-only">PARAMS</span>
																</button>
															)}
													</div>
												</td>

												{/* Output Size */}
												<td
													className="border-b px-3 py-2 text-right"
													style={cellStyle}
												>
													{isDoneRow && item.outputSize !== undefined
														? formatBytes(item.outputSize)
														: "—"}
												</td>

												{/* Delta */}
												<td
													className="border-b px-3 py-2 text-right"
													style={cellStyle}
												>
													{isDoneRow && item.outputSize !== undefined ? (
														<span
															style={{
																color:
																	item.file.size > item.outputSize
																		? "var(--accent)"
																		: "var(--ink-muted)",
															}}
														>
															{formatDelta(item.file.size, item.outputSize)}
														</span>
													) : (
														"—"
													)}
												</td>

												{/* Status / Live Progress */}
												<td
													className="border-b px-3 py-2 text-left"
													style={cellStyle}
												>
													{isConvertingRow ? (
														<div className="flex flex-col gap-1">
															<div
																className="h-1.5 w-24 overflow-hidden rounded-full"
																style={{ background: "var(--rule-subtle)" }}
															>
																<div
																	className="h-full transition-all rounded-full"
																	style={{
																		width: `${item.ratio * 100}%`,
																		background: "var(--accent)",
																	}}
																/>
															</div>
															<span className="text-[10px]">
																{formatPercent(item.ratio)} ·{" "}
																{item.phase || "CONVERTING"}
															</span>
														</div>
													) : isDoneRow ? (
														<span
															className="mono border px-2 py-0.5 text-[10px] rounded-full font-bold"
															style={{
																color: "var(--accent)",
																borderColor: "var(--accent)",
																background: "var(--ground)",
															}}
														>
															✓ DONE
														</span>
													) : isErrorRow ? (
														<div className="flex items-center gap-1.5">
															<span
																className="mono border px-1.5 py-0.5 text-[10px]"
																style={{
																	color: "var(--rule-strong)",
																	borderColor: "var(--rule-strong)",
																	borderRadius: "var(--radius)",
																}}
															>
																ERROR
															</span>
															<button
																type="button"
																onClick={() => retryItem(item.id)}
																className="mono text-[10px]"
																style={{
																	color: "var(--accent)",
																	cursor: "pointer",
																	textDecoration: "underline",
																}}
															>
																RETRY
															</button>
														</div>
													) : (
														<span
															style={{
																color: "var(--ink-muted)",
															}}
														>
															{item.status.toUpperCase()}
														</span>
													)}
												</td>

												{/* Actions: Save / Preview / Remove */}
												<td
													className="border-b px-3 py-2 text-right"
													style={cellStyle}
												>
													{isDoneRow ? (
														<div className="flex items-center justify-end gap-1.5">
															{category === "image" && item.output && (
																<button
																	type="button"
																	onClick={() => setActivePreviewItem(item)}
																	aria-label={`Preview ${item.file.name}`}
																	className="mono border px-2.5 py-0.5 text-[10px] rounded-full hover:border-[var(--ink)]"
																	style={{
																		color: "var(--ink-muted)",
																		borderColor: "var(--rule-subtle)",
																		background: "transparent",
																		cursor: "pointer",
																	}}
																>
																	VIEW
																</button>
															)}
															{item.output &&
																getAvailableTargetFormatsForFile(
																	item.tool?.output.ext ?? item.targetExt,
																).length > 0 && (
																	<div className="inline-flex items-center gap-1">
																		<button
																			type="button"
																			data-testid="row-continue-btn"
																			onClick={() => handleContinueRow(item)}
																			aria-label={`Continue conversion for ${item.file.name}`}
																			title={`Continue conversion from ${(item.tool?.output.ext ?? item.targetExt).toUpperCase()} output`}
																			className="mono border px-2.5 py-0.5 text-[11px] font-medium transition-all hover:bg-[var(--accent)] hover:text-[var(--ground)] rounded-full"
																			style={{
																				color: "var(--accent)",
																				borderColor: "var(--accent)",
																				background: "transparent",
																				cursor: "pointer",
																			}}
																		>
																			CONTINUE →
																		</button>
																		{getAvailableTargetFormatsForFile(
																			item.tool?.output.ext ?? item.targetExt,
																		)
																			.slice(0, 2)
																			.map((opt) => (
																				<button
																					key={opt.ext}
																					type="button"
																					data-testid={`row-continue-target-${opt.ext}`}
																					onClick={() =>
																						handleContinueRow(item, opt.ext)
																					}
																					aria-label={`Continue conversion to ${opt.label}`}
																					title={`Continue directly to ${opt.label}`}
																					className="mono border px-2 py-0.5 text-[10px] opacity-80 hover:opacity-100 hover:border-[var(--accent)] hover:text-[var(--accent)] rounded-full"
																					style={{
																						borderColor: "var(--rule-subtle)",
																						color: "var(--ink)",
																						background: "var(--surface)",
																						cursor: "pointer",
																					}}
																				>
																					→ {opt.label}
																				</button>
																			))}
																	</div>
																)}
															<button
																type="button"
																onClick={() => handleSaveRow(item)}
																aria-label={`Save ${item.file.name}`}
																className="mono border px-3 py-0.5 text-[11px] font-semibold rounded-full"
																style={{
																	color: "var(--ground)",
																	borderColor: "var(--accent)",
																	background: "var(--accent)",
																	cursor: "pointer",
																}}
															>
																SAVE
															</button>
														</div>
													) : (
														<button
															type="button"
															disabled={isConverting}
															onClick={() => removeItem(item.id)}
															aria-label={`Remove ${item.file.name}`}
															className="mono px-2 py-0.5 text-[12px] rounded-full hover:bg-[var(--surface)] transition-colors"
															style={{
																color: "var(--ink-muted)",
																background: "transparent",
																cursor: "pointer",
															}}
														>
															✕
														</button>
													)}
												</td>
											</tr>

											{/* Inline Config Drawer Row */}
											{item.isConfigOpen && item.tool?.quality?.advanced && (
												<tr
													data-testid={`config-row-${item.id}`}
													style={{
														background: "var(--ground)",
													}}
												>
													<td
														colSpan={8}
														className="border-b px-4 py-3"
														style={cellStyle}
													>
														<div
															className="flex flex-col gap-3 p-4 border rounded-xl"
															style={{
																borderColor: "var(--rule-subtle)",
																background: "var(--surface)",
															}}
														>
															<div className="flex items-center justify-between">
																<div className="inline-flex items-center gap-2">
																	<span className="mono text-[10px] tracking-wider uppercase font-semibold text-[var(--accent)] border border-[var(--accent)] px-2 py-0.5 rounded-full bg-[var(--ground)]">
																		PARAMS
																	</span>
																	<span
																		className="mono text-[11px] font-semibold"
																		style={{ color: "var(--accent)" }}
																	>
																		[ CONFIGURATION:{" "}
																		{item.tool.seo.h1?.toUpperCase() ||
																			item.tool.id.toUpperCase()}{" "}
																		]
																	</span>
																</div>
																<button
																	type="button"
																	onClick={() => toggleItemConfig(item.id)}
																	className="mono text-[10px] border px-2.5 py-0.5 rounded-full hover:border-[var(--ink)] transition-colors"
																	style={{
																		borderColor: "var(--rule-subtle)",
																		color: "var(--ink-muted)",
																		cursor: "pointer",
																	}}
																>
																	CLOSE ✕
																</button>
															</div>
															<div className="flex flex-wrap items-center gap-4 pt-1">
																{item.tool.quality.advanced.map((param) => {
																	if (
																		param.control === "slider" ||
																		param.control === "stepper"
																	) {
																		const currentVal =
																			(item.customParams?.[
																				param.key
																			] as number) ?? param.default;
																		return (
																			<div
																				key={param.key}
																				className="flex items-center gap-2"
																			>
																				<label
																					htmlFor={`param-${item.id}-${param.key}`}
																					className="mono text-[11px]"
																					style={{
																						color: "var(--ink-muted)",
																					}}
																				>
																					{param.label}:
																				</label>
																				<input
																					id={`param-${item.id}-${param.key}`}
																					type="number"
																					min={param.min}
																					max={param.max}
																					step={param.step}
																					value={currentVal}
																					onChange={(e) =>
																						updateItemParam(
																							item.id,
																							param.key,
																							Number.parseFloat(
																								e.target.value,
																							) || 0,
																						)
																					}
																					className="mono border px-2 py-0.5 text-[11px] w-20"
																					style={{
																						borderColor: "var(--rule-strong)",
																						background: "var(--ground)",
																						color: "var(--ink)",
																						borderRadius: "var(--radius)",
																					}}
																				/>
																			</div>
																		);
																	}
																	if (param.control === "select") {
																		const currentVal =
																			(item.customParams?.[
																				param.key
																			] as string) ?? param.default;
																		return (
																			<div
																				key={param.key}
																				className="flex items-center gap-2"
																			>
																				<label
																					htmlFor={`param-${item.id}-${param.key}`}
																					className="mono text-[11px]"
																					style={{
																						color: "var(--ink-muted)",
																					}}
																				>
																					{param.label}:
																				</label>
																				<select
																					id={`param-${item.id}-${param.key}`}
																					value={currentVal}
																					onChange={(e) =>
																						updateItemParam(
																							item.id,
																							param.key,
																							e.target.value,
																						)
																					}
																					className="mono border px-2 py-0.5 text-[11px]"
																					style={{
																						borderColor: "var(--rule-strong)",
																						background: "var(--ground)",
																						color: "var(--ink)",
																						borderRadius: "var(--radius)",
																					}}
																				>
																					{param.options.map((opt) => (
																						<option
																							key={opt.value}
																							value={opt.value}
																						>
																							{opt.label}
																						</option>
																					))}
																				</select>
																			</div>
																		);
																	}
																	if (param.control === "toggle") {
																		const currentVal =
																			(item.customParams?.[
																				param.key
																			] as boolean) ?? param.default;
																		return (
																			<label
																				key={param.key}
																				className="flex items-center gap-2 cursor-pointer"
																			>
																				<input
																					type="checkbox"
																					checked={currentVal}
																					onChange={(e) =>
																						updateItemParam(
																							item.id,
																							param.key,
																							e.target.checked,
																						)
																					}
																				/>
																				<span
																					className="mono text-[11px]"
																					style={{ color: "var(--ink)" }}
																				>
																					{param.label}
																				</span>
																			</label>
																		);
																	}
																	return null;
																})}
															</div>
														</div>
													</td>
												</tr>
											)}

											{/* Inline Error Panel Row */}
											{isErrorRow && item.error && (
												<tr data-testid="item-error-row">
													<td colSpan={8} className="border-b p-0">
														<ErrorPanel
															code={item.error.code}
															detail={item.error.message}
															inputFormat={item.ext}
															report={{
																toolId:
																	item.tool?.id ??
																	item.toolId ??
																	item.targetId ??
																	"unknown",
																inputName: item.file.name,
															}}
														/>
													</td>
												</tr>
											)}
										</Fragment>
									);
								})}

								{displayedItems.length === 0 && (
									<tr>
										<td
											colSpan={8}
											className="border-b px-3 py-6 text-center text-[12px]"
											style={{ ...cellStyle, color: "var(--ink-muted)" }}
										>
											No files match &ldquo;{tableSearch}&rdquo; in current
											filter
										</td>
									</tr>
								)}
							</tbody>
						</table>
					</div>

					{/* Secondary Dropzone Strip: Allows fast ingestion without leaving table view */}
					{/* biome-ignore lint/a11y/useSemanticElements: drop zone needs drag-and-drop handlers and a nested file input, which a native <button> can't host. */}
					<div
						role="button"
						tabIndex={0}
						onDragOver={(e) => {
							e.preventDefault();
							setDropActive(true);
						}}
						onDragLeave={() => setDropActive(false)}
						onDrop={(e) => {
							e.preventDefault();
							setDropActive(false);
							if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
								handleFiles(Array.from(e.dataTransfer.files));
							} else {
								const uri =
									e.dataTransfer.getData("text/uri-list") ||
									e.dataTransfer.getData("URL");
								if (uri) {
									window.dispatchEvent(
										new CustomEvent("convrtr:fetch-url", {
											detail: { url: uri },
										}),
									);
								}
							}
						}}
						onClick={() =>
							document.getElementById(secondaryDropInputId)?.click()
						}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								document.getElementById(secondaryDropInputId)?.click();
							}
						}}
						className="mono flex items-center justify-center border border-dashed py-3.5 text-center transition-all w-full max-w-full min-w-0 rounded-xl"
						style={{
							borderColor: dropActive ? "var(--accent)" : "var(--rule-subtle)",
							background: dropActive ? "var(--surface)" : "var(--ground)",
							cursor: "pointer",
						}}
					>
						<span
							className="inline-flex items-center gap-2 text-[11px] font-medium"
							style={{ color: "var(--ink-muted)" }}
						>
							<span className="text-[13px] leading-none">+</span>
							<span>DROP MORE FILES HERE OR CLICK TO BROWSE</span>
						</span>
						<input
							id={secondaryDropInputId}
							type="file"
							multiple
							hidden
							accept={[
								...ALL_ACCEPTS.mime,
								...ALL_ACCEPTS.ext.map((e) => `.${e}`),
							].join(",")}
							onChange={(e) => {
								if (e.target.files) {
									handleFiles(Array.from(e.target.files));
								}
							}}
						/>
					</div>

					{/* Action & Status Footer */}
					<div
						className="flex flex-wrap items-center justify-between gap-4 border p-4 w-full max-w-full min-w-0 rounded-2xl shadow-sm"
						style={{
							borderColor: "var(--rule-subtle)",
							background: "var(--surface)",
						}}
					>
						{/* Left status overview */}
						<div className="flex items-center gap-3">
							<span
								className="mono text-[13px]"
								style={{ color: "var(--ink-muted)" }}
							>
								{isConverting
									? `CONVERTING · ELAPSED ${formatDuration(elapsedSeconds)}`
									: doneCount > 0
										? `${doneCount} of ${selectedCount} files converted`
										: `${selectedCount} files ready to convert`}
							</span>

							{errorCount > 0 && !isConverting && (
								<button
									type="button"
									onClick={retryAllFailed}
									className="mono border px-3 py-1 text-[11px] rounded-full"
									style={{
										color: "var(--accent)",
										borderColor: "var(--accent)",
										background: "var(--ground)",
										cursor: "pointer",
									}}
								>
									RETRY FAILED ({errorCount})
								</button>
							)}
						</div>

						{/* Right action buttons */}
						<div className="flex items-center gap-3">
							{isConverting ? (
								<button
									type="button"
									onClick={cancelConversion}
									className="mono border px-4 py-2 text-[12px] rounded-full"
									style={{
										color: "var(--ink)",
										borderColor: "var(--ink)",
										background: "transparent",
										cursor: "pointer",
									}}
								>
									CANCEL
								</button>
							) : (
								<>
									<button
										type="button"
										onClick={clearAll}
										className="mono border px-3.5 py-2 text-[12px] rounded-full hover:border-[var(--ink)] transition-colors"
										style={{
											color: "var(--ink-muted)",
											borderColor: "var(--rule-subtle)",
											background: "transparent",
											cursor: "pointer",
										}}
									>
										CLEAR ALL
									</button>

									{doneCount > 0 && (
										<button
											type="button"
											onClick={handleDownloadAllZip}
											className="mono border px-4 py-2 text-[12px] font-medium inline-flex items-center gap-1.5 rounded-full"
											style={{
												color: "var(--ground)",
												background: "var(--ink)",
												borderColor: "var(--ink)",
												cursor: "pointer",
											}}
										>
											<span>DOWNLOAD ALL (ZIP)</span>
											<span className="opacity-70 text-[10px] tracking-wider font-sans">
												⇧⌘S
											</span>
										</button>
									)}

									{doneCount > 0 && (
										<button
											type="button"
											data-testid="continue-outputs-btn"
											onClick={() => handleContinueOutputs()}
											className="mono border px-4 py-2 text-[12px] font-medium transition-all hover:bg-[var(--accent)] hover:text-[var(--ground)] inline-flex items-center gap-1.5 rounded-full"
											style={{
												color: "var(--accent)",
												borderColor: "var(--accent)",
												background: "transparent",
												cursor: "pointer",
											}}
											title="Continue conversion with output files (Shift+Cmd+C)"
										>
											<span>
												CONTINUE WITH OUTPUTS (
												{selectedDoneItems.length > 0
													? selectedDoneItems.length
													: doneItems.length}
												) →
											</span>
											<span className="opacity-75 text-[10px] tracking-wider font-sans">
												⇧⌘C
											</span>
										</button>
									)}

									<button
										type="button"
										disabled={selectedCount === 0}
										onClick={startConversion}
										className="mono border px-6 py-2 text-[13px] font-semibold transition-opacity inline-flex items-center gap-2 rounded-full shadow-sm"
										style={{
											color: "var(--ground)",
											background: "var(--ink)",
											borderColor: "var(--ink)",
											opacity: selectedCount === 0 ? 0.4 : 1,
											cursor: selectedCount === 0 ? "not-allowed" : "pointer",
										}}
									>
										<span>
											CONVERT {selectedCount > 0 ? `${selectedCount} ` : ""}
											{selectedCount === 1 ? "FILE" : "FILES"}
										</span>
										<span className="opacity-70 text-[10px] tracking-wider font-sans">
											⌘↵
										</span>
									</button>
								</>
							)}
						</div>
					</div>
				</div>
			)}

			{/* Accessibility Live Region for Screen Readers */}
			<div role="status" aria-live="polite" className="sr-only">
				{a11yAnnouncement}
			</div>
		</div>
	);
}
