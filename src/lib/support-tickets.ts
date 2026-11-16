/**
 * Support tickets: user-raised and automatic.
 *
 * Two origins feed one local queue, which the admin dashboard's tickets tab
 * reads:
 *
 * - `user`: filed explicitly from `/support` after the visitor submits the
 *   ticket generator. Visible, opt-in, carries whatever they typed.
 * - `auto`: filed silently on every conversion failure by the instrument
 *   (`MasterConverterClient`, `ToolClient`). The visitor sees nothing change
 *   -- no prompt, no delay, no extra UI -- while every failure lands here
 *   and in the admin inbox via `/api/send`. Nothing is throttled or dropped:
 *   failures that arrive together are delivered together as one digest.
 *
 * Tickets carry file *metadata* (name, size, extension) -- never bytes,
 * never content. What leaves the device passes through `maskPii` first, so
 * emails, phone/card/ID numbers, IPs, account names in paths and URL
 * secrets are masked; the local copy in this browser is left as recorded.
 */

import { isExtensionContext } from "@/lib/api-base";
import {
	deliverToMaintainer,
	enqueueSubmission,
	type FormPayload,
	releaseQueuedSubmission,
	removeQueuedSubmission,
	SEND_OWNERSHIP_MS,
} from "@/lib/form-dispatch";
import { maskPii, maskPiiDeep } from "@/lib/pii-mask";

export type TicketOrigin = "auto" | "user";
export type TicketSource = "website" | "extension";
/**
 * - `sent`: the maintainer inbox confirmed receipt.
 * - `throttled`: legacy only. Earlier builds skipped repeat alerts within an
 *   hour; records with this status may still exist in a browser.
 * - `queued`: delivery failed; saved for automatic retry.
 * - `failed`: delivery failed and could not be saved for retry.
 * - `local-only`: never sent (recorded on this device only).
 */
export type TicketEmailStatus =
	| "sent"
	| "throttled"
	| "queued"
	| "failed"
	| "local-only";

/** Everything an admin needs to reproduce a failure without the file. */
export interface FailureTelemetry {
	/** Machine-readable taxonomy code (`ErrorCode`) or equivalent. */
	errorCode: string;
	/** Engine / pipeline error message. */
	errorMessage: string;
	/** Tool ids attempted, in pipeline order. Empty for non-tool jobs. */
	toolIds: string[];
	/** Named operation for jobs with no tool (e.g. `merge-pdf`). */
	operation?: string;
	/** Index into `toolIds` of the step that threw, if known. */
	failedStepIndex?: number;
	/** Source file metadata -- never bytes. */
	fileName: string;
	fileSize: number;
	inputExt: string;
	/** Requested target (ext or tool id). */
	target?: string;
	/** Multi-hop chain (`StagedConversion.lineage`), when chained. */
	lineage?: { parentName: string; step: number };
	/** Quality preset active at failure time. */
	presetId?: string;
	/** Wall-clock conversion time before failure, when measured. */
	durationMs?: number;
	/** Page / surface where it failed. */
	path?: string;
	userAgent?: string;
	cores?: number;
	/** Full system-diagnostics markdown, when collected. */
	systemMarkdown?: string;
}

export interface SupportTicket {
	id: string;
	createdAt: number;
	origin: TicketOrigin;
	source: TicketSource;
	topic: string;
	summary: string;
	/** Only on `user` tickets: what the visitor wrote. */
	userMessage?: string;
	telemetry: FailureTelemetry;
	email: TicketEmailStatus;
}

const STORE_KEY = "convrtr_support_tickets_v1";
/** Written by earlier builds' hourly cooldown; removed on first use. */
const LEGACY_COOLDOWN_KEY = "convrtr_auto_ticket_cooldown_v1";
const STAGED_KEY = "convrtr_staged_error_report_v1";
/** Local queue cap: failures are frequent, admin attention is not. */
const MAX_STORED = 200;
/**
 * Failures that arrive while a report is in flight are gathered and sent
 * together. At one report per 10 s a large failing batch uses 6 of
 * `/api/send`'s 10 sends per minute per IP, leaving 4 for the visitor's own
 * forms, and stays well inside the Resend quota, without dropping a single
 * failure (a longer wait only makes the next digest bigger).
 */
const DIGEST_SPACING_MS = 10_000;
/** Below `/api/send`'s 20000-character diagnostics limit. */
const DIGEST_MAX_CHARS = 16000;
/** Below `/api/send`'s 8000-character message limit. */
const DIGEST_MESSAGE_MAX = 7500;

function storage(): Storage | null {
	if (typeof window === "undefined") return null;
	try {
		return window.sessionStorage && window.localStorage;
	} catch {
		return null;
	}
}

function makeId(prefix: string): string {
	return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function getTickets(): SupportTicket[] {
	const store = storage();
	if (!store) return [];
	try {
		const raw = store.getItem(STORE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return (parsed as SupportTicket[]).sort(
			(a, b) => b.createdAt - a.createdAt,
		);
	} catch {
		return [];
	}
}

function saveTickets(tickets: SupportTicket[]): void {
	const store = storage();
	if (!store) return;
	try {
		store.setItem(STORE_KEY, JSON.stringify(tickets.slice(0, MAX_STORED)));
	} catch {
		// Quota: drop oldest silently -- the queue is diagnostic, not data.
		try {
			store.setItem(STORE_KEY, JSON.stringify(tickets.slice(0, 50)));
		} catch {
			// Unavailable storage; the email path below still fires.
		}
	}
}

export function clearTickets(): void {
	const store = storage();
	if (!store) return;
	try {
		store.removeItem(STORE_KEY);
	} catch {
		// Unavailable storage.
	}
}

export function buildAutoTicketMarkdown(ticket: SupportTicket): string {
	const t = ticket.telemetry;
	const lines = [
		`# [CONVRTR] AUTO-FAILURE: ${t.toolIds.join(" > ") || t.operation || "unknown"} — ${t.errorCode}`,
		"",
		`**Ticket**: ${ticket.id}`,
		`**Date**: ${new Date(ticket.createdAt).toISOString()}`,
		`**Source**: ${ticket.source} (automatic, visitor not interrupted)`,
		"",
		"## FAILURE CHAIN",
		`- Error: \`${t.errorCode}\` — ${t.errorMessage}`,
		`- Pipeline: ${t.toolIds.length > 0 ? t.toolIds.map((id, i) => (i === t.failedStepIndex ? `[${id} <- FAILED]` : id)).join(" > ") : (t.operation ?? "unknown")}`,
		t.lineage
			? `- Process chain: step ${t.lineage.step} chained from \`${t.lineage.parentName}\``
			: "- Process chain: single conversion (no chaining)",
		t.durationMs !== undefined ? `- Time to failure: ${t.durationMs}ms` : null,
		"",
		"## INPUT (metadata only, never bytes)",
		`- File: \`${t.fileName}\` (${t.fileSize} bytes, .${t.inputExt})`,
		t.target ? `- Target: \`${t.target}\`` : null,
		t.presetId ? `- Quality preset: \`${t.presetId}\`` : null,
		"",
		"## ENVIRONMENT",
		t.path ? `- Path: \`${t.path}\`` : null,
		t.cores !== undefined ? `- Cores: ${t.cores}` : null,
		t.userAgent ? `- UA: ${t.userAgent}` : null,
		t.systemMarkdown ? "" : null,
		t.systemMarkdown ? t.systemMarkdown : null,
	].filter((line): line is string => line !== null);
	return lines.join("\n");
}

function failureLabel(t: FailureTelemetry): string {
	return `${t.toolIds.join(" > ") || t.operation || "unknown"} — ${t.errorCode}`;
}

/** The copy of a ticket that may leave the device. */
function maskedForReport(ticket: SupportTicket): SupportTicket {
	return {
		...ticket,
		summary: maskPii(ticket.summary),
		userMessage: ticket.userMessage ? maskPii(ticket.userMessage) : undefined,
		telemetry: maskPiiDeep(ticket.telemetry),
	};
}

/**
 * One email for a group of failures. System diagnostics are usually
 * identical across a session's failures, so they are printed once.
 */
export function buildAutoReportPayload(batch: SupportTicket[]): FormPayload {
	const masked = batch.map(maskedForReport);
	const systems = new Set(masked.map((t) => t.telemetry.systemMarkdown ?? ""));
	const shared =
		systems.size === 1 ? (masked[0]?.telemetry.systemMarkdown ?? "") : "";
	const sections = masked.map((t) =>
		buildAutoTicketMarkdown(
			shared
				? { ...t, telemetry: { ...t.telemetry, systemMarkdown: undefined } }
				: t,
		),
	);
	if (shared) {
		sections.push(`## SYSTEM (shared by every failure above)\n${shared}`);
	}
	const labels = [...new Set(masked.map((t) => failureLabel(t.telemetry)))];
	const subject =
		masked.length === 1
			? `[AUTO] ${labels[0]}`
			: `[AUTO] ${masked.length} failures: ${labels.slice(0, 2).join("; ")}${labels.length > 2 ? ` +${labels.length - 2} more` : ""}`;
	let message = masked.map((t) => `- ${t.summary}`).join("\n");
	if (message.length > DIGEST_MESSAGE_MAX) {
		message = `${message.slice(0, DIGEST_MESSAGE_MAX)}\n(list truncated; every failure is in the diagnostics below)`;
	}
	return {
		type: "support_ticket",
		topicOrCategory: "auto-failure",
		subject,
		message,
		diagnosticReportMarkdown: sections.join("\n\n---\n\n"),
	};
}

function patchStatus(ids: string[], status: TicketEmailStatus): void {
	try {
		const set = new Set(ids);
		saveTickets(
			getTickets().map((t) => (set.has(t.id) ? { ...t, email: status } : t)),
		);
	} catch {
		// Store patch is best-effort.
	}
}

let buffer: SupportTicket[] = [];
let sending = false;
let lastSendAt = 0;
let spacingTimer: ReturnType<typeof setTimeout> | null = null;
let exitHookBound = false;

/** The largest group that fits one email, leaving the rest buffered. */
function takeBatch(): SupportTicket[] {
	const batch: SupportTicket[] = [];
	let chars = 0;
	while (buffer.length > 0) {
		const next = buffer[0] as SupportTicket;
		const size = buildAutoTicketMarkdown(next).length;
		if (batch.length > 0 && chars + size > DIGEST_MAX_CHARS) break;
		batch.push(next);
		chars += size;
		buffer.shift();
	}
	return batch;
}

/**
 * Outbox delivery: the report is persisted to the retry queue first, then
 * sent, then removed once the inbox confirms. Closing the tab mid-send
 * leaves it queued for the next visit instead of losing it.
 */
async function deliverBatch(
	batch: SupportTicket[],
): Promise<TicketEmailStatus> {
	const payload = buildAutoReportPayload(batch);
	const queued = enqueueSubmission(payload, {
		silent: true,
		sendingForMs: SEND_OWNERSHIP_MS,
	});
	let delivered = false;
	try {
		delivered = await deliverToMaintainer(payload, {
			submissionId: queued?.queueId,
			submittedAt: queued?.queuedAt,
		});
	} catch {
		delivered = false;
	}
	if (delivered) {
		if (queued) removeQueuedSubmission(queued.queueId);
		return "sent";
	}
	if (queued) releaseQueuedSubmission(queued.queueId);
	return queued ? "queued" : "failed";
}

/** Sends now if the spacing allows, otherwise once it does. */
function schedulePump(): void {
	if (sending || spacingTimer) return;
	const wait = lastSendAt + DIGEST_SPACING_MS - Date.now();
	if (wait <= 0) {
		void pump();
		return;
	}
	spacingTimer = setTimeout(() => {
		spacingTimer = null;
		void pump();
	}, wait);
}

async function pump(): Promise<void> {
	if (sending) return;
	const batch = takeBatch();
	if (batch.length === 0) return;
	sending = true;
	lastSendAt = Date.now();
	try {
		const status = await deliverBatch(batch);
		patchStatus(
			batch.map((t) => t.id),
			status,
		);
	} finally {
		sending = false;
		if (buffer.length > 0) schedulePump();
	}
}

/** On tab close, buffered failures go to the retry queue (sync storage). */
function persistBufferOnExit(): void {
	if (buffer.length === 0) return;
	const pending = buffer;
	buffer = [];
	if (spacingTimer) {
		clearTimeout(spacingTimer);
		spacingTimer = null;
	}
	const queued = enqueueSubmission(buildAutoReportPayload(pending), {
		silent: true,
	});
	patchStatus(
		pending.map((t) => t.id),
		queued ? "queued" : "failed",
	);
}

function bindExitHook(): void {
	if (exitHookBound || typeof window === "undefined") return;
	exitHookBound = true;
	try {
		window.addEventListener("pagehide", persistBufferOnExit);
		window.localStorage.removeItem(LEGACY_COOLDOWN_KEY);
	} catch {
		// Without the hook a tab closed mid-burst can drop buffered reports.
	}
}

/** Test seam: settle module state between cases. */
export function resetAutoReportStateForTests(): void {
	buffer = [];
	sending = false;
	lastSendAt = 0;
	if (spacingTimer) clearTimeout(spacingTimer);
	spacingTimer = null;
}

/**
 * File an automatic ticket for a failed conversion. Never throws, never
 * touches the UI: the visitor's retry/dismiss flow continues untouched
 * while the failure lands in the local queue and the admin inbox (every
 * failure, grouped into digests when several arrive together).
 * Fire-and-forget -- callers must not await it.
 */
export function fileAutoTicket(
	telemetry: FailureTelemetry,
	source: TicketSource = isExtensionContext() ? "extension" : "website",
): SupportTicket | null {
	try {
		const ticket: SupportTicket = {
			id: makeId("auto"),
			createdAt: Date.now(),
			origin: "auto",
			source,
			topic: "auto-failure",
			summary: `${telemetry.toolIds.join(" > ") || telemetry.operation || "conversion"} failed (${telemetry.errorCode}): ${telemetry.fileName}`,
			telemetry: {
				...telemetry,
				path:
					telemetry.path ??
					(typeof window !== "undefined"
						? window.location.pathname
						: undefined),
				userAgent:
					telemetry.userAgent ??
					(typeof navigator !== "undefined" ? navigator.userAgent : undefined),
				cores:
					telemetry.cores ??
					(typeof navigator !== "undefined"
						? navigator.hardwareConcurrency
						: undefined),
			},
			email: "local-only",
		};
		saveTickets([ticket, ...getTickets()]);
		bindExitHook();
		buffer.push(ticket);
		schedulePump();
		return ticket;
	} catch {
		return null;
	}
}

/** Persist a visitor-submitted ticket alongside auto ones for one admin queue. */
export function saveUserTicket(input: {
	topic: string;
	summary: string;
	userMessage?: string;
	source?: TicketSource;
	telemetry: FailureTelemetry;
	email?: TicketEmailStatus;
}): SupportTicket | null {
	try {
		const ticket: SupportTicket = {
			id: makeId("user"),
			createdAt: Date.now(),
			origin: "user",
			source: input.source ?? (isExtensionContext() ? "extension" : "website"),
			topic: input.topic,
			summary: input.summary,
			userMessage: input.userMessage,
			telemetry: input.telemetry,
			// Only the caller knows whether delivery succeeded; never assume it.
			email: input.email ?? "local-only",
		};
		saveTickets([ticket, ...getTickets()]);
		return ticket;
	} catch {
		return null;
	}
}

export interface StagedErrorReport {
	toolId: string;
	code: string;
	message: string;
	inputName?: string;
	stagedAt: number;
}

/**
 * Handoff from an `ErrorPanel` "report issue" action to `/support`: the
 * panel stages the failure, navigates, and the support page consumes it to
 * prefill the ticket generator. Session-scoped -- a staged report never
 * survives a tab close, and consuming deletes it.
 */
export function stageErrorReport(
	report: Omit<StagedErrorReport, "stagedAt">,
): void {
	try {
		if (typeof window === "undefined") return;
		window.sessionStorage.setItem(
			STAGED_KEY,
			JSON.stringify({ ...report, stagedAt: Date.now() }),
		);
	} catch {
		// Storage unavailable; the support page works unprefilled.
	}
}

export function consumeStagedErrorReport(): StagedErrorReport | null {
	try {
		if (typeof window === "undefined") return null;
		const raw = window.sessionStorage.getItem(STAGED_KEY);
		if (!raw) return null;
		window.sessionStorage.removeItem(STAGED_KEY);
		const parsed = JSON.parse(raw) as StagedErrorReport;
		if (!parsed || typeof parsed.toolId !== "string") return null;
		return parsed;
	} catch {
		return null;
	}
}
