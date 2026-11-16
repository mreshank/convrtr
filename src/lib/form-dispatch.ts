import { apiUrl } from "@/lib/api-base";

export interface FormPayload {
	type: "feedback" | "contact" | "support_ticket";
	name?: string;
	email?: string;
	topicOrCategory: string;
	subject?: string;
	message: string;
	rating?: number;
	recentError?: string;
	diagnosticReportMarkdown?: string;
}

export interface DispatchResult {
	success: boolean;
	mode: "online_transmitted" | "offline_queued" | "failed";
	/** True when an undelivered message was saved for automatic retry. */
	queued: boolean;
	mailtoUrl: string;
	ticketMarkdown: string;
	message: string;
}

const DEFAULT_RECEIVER_EMAIL = "contact@mreshank.com";
const DEFAULT_ENDPOINT = `https://formsubmit.co/ajax/${DEFAULT_RECEIVER_EMAIL}`;
const LOCAL_STORAGE_QUEUE_KEY = "convrtr_pending_submissions";
const RESEND_ENDPOINT = "/api/send";

/**
 * Fetches with a hard deadline.
 *
 * Without this a stalled network leaves the feedback form spinning forever, and
 * in non-browser test environments carrying a real fetch implementation a slow
 * or hanging endpoint does the same to the suite. On the deadline the request
 * is aborted (where AbortController exists) and the race rejects, so the
 * caller's catch path decides what a slow network means.
 */
async function postWithTimeout(
	endpoint: string,
	init: RequestInit,
	timeoutMs = 4000,
): Promise<Response> {
	const controller =
		typeof AbortController === "undefined" ? undefined : new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timerPromise = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller?.abort();
			reject(new DOMException("Request timed out", "AbortError"));
		}, timeoutMs);
	});
	try {
		return await Promise.race([
			fetch(
				endpoint,
				controller ? { ...init, signal: controller.signal } : init,
			),
			timerPromise,
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Decides whether the fallback form service actually accepted a submission.
 *
 * `res.ok` alone is not enough: FormSubmit answers HTTP 200 with
 * `{"success":"false", ...}` when it refuses a submission (for example a
 * form not yet activated for this site). Trusting the status code told the
 * user "TRANSMISSION SUCCESSFUL" while the message went nowhere and was
 * never queued for retry. Only an explicit negative is treated as refusal,
 * so an endpoint with a different (or empty) body still counts on `res.ok`.
 */
async function isAcceptedByFormService(res: Response): Promise<boolean> {
	if (!res.ok) return false;
	let body: unknown;
	try {
		body = await res.clone().json();
	} catch {
		return true;
	}
	if (!body || typeof body !== "object") return true;
	const record = body as Record<string, unknown>;
	if ("success" in record && String(record.success) !== "true") return false;
	if ("ok" in record && String(record.ok) !== "true") return false;
	return true;
}

/**
 * Formats a clean, readable Markdown ticket for the user to copy or submit to GitHub/email.
 */
export function buildTicketMarkdown(payload: FormPayload): string {
	const lines: string[] = [
		`# [CONVRTR] ${payload.type.toUpperCase()}: ${payload.subject || payload.topicOrCategory.toUpperCase()}`,
		"",
		`**Type**: ${payload.type.toUpperCase()}`,
		`**Topic / Category**: ${payload.topicOrCategory}`,
	];

	if (payload.rating !== undefined) {
		lines.push(`**Rating**: ${payload.rating}/5`);
	}
	if (payload.name) {
		lines.push(`**Sender**: ${payload.name}`);
	}
	if (payload.email) {
		lines.push(`**Contact Email**: ${payload.email}`);
	}

	lines.push(`**Date**: ${new Date().toISOString()}`);
	lines.push("");
	lines.push("### DETAILS");
	lines.push(payload.message.trim());

	if (payload.recentError) {
		lines.push("");
		lines.push("### RECENT CONVERSION ERROR DETECTED");
		lines.push("```text");
		lines.push(payload.recentError);
		lines.push("```");
	}

	if (payload.diagnosticReportMarkdown) {
		lines.push("");
		lines.push(payload.diagnosticReportMarkdown);
	}

	return lines.join("\n");
}

/**
 * Builds a valid mailto: URL pre-filled with the user's inquiry and diagnostics.
 */
export function buildMailtoUrl(payload: FormPayload): string {
	const subjectPrefix =
		payload.type === "feedback"
			? `[FEEDBACK ${payload.topicOrCategory.toUpperCase()}]`
			: payload.type === "support_ticket"
				? `[SUPPORT ${payload.topicOrCategory.toUpperCase()}]`
				: `[INQUIRY ${payload.topicOrCategory.toUpperCase()}]`;

	const subject = `${subjectPrefix} ${payload.subject || payload.message.slice(0, 40) || "Project Communication"}`;
	const body = buildTicketMarkdown(payload);

	return `mailto:${DEFAULT_RECEIVER_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/**
 * A submission waiting in this browser for delivery. `queueId` lets a flush
 * remove exactly what it delivered, so items added meanwhile (by this tab or
 * another) are never wiped.
 */
export interface QueuedSubmission extends FormPayload {
	queueId: string;
	queuedAt: string;
	/** Automatic failure tickets: retried like everything else, but never
	 * shown to the visitor, who did not knowingly submit anything. */
	silent?: boolean;
	/** Epoch ms until which a direct send owns this item; flushes skip it
	 * meanwhile so the same item is not delivered twice. */
	sendingUntil?: number;
}

/** Fired on `window` whenever the pending queue changes in this tab. */
export const PENDING_QUEUE_EVENT = "convrtr:pending-queue-changed";
/** Bound on stored items; text payloads only, so this is far below quota. */
const MAX_QUEUED = 100;
/**
 * How long a direct send owns the item it saved before sending. Must exceed
 * the worst case of one delivery attempt (intake 15 s + form service 4 s), so
 * a flush in another tab never sends the same item concurrently.
 */
export const SEND_OWNERSHIP_MS = 30_000;
/**
 * Automatic tickets retried per flush. The intake allows 10 sends per minute
 * per IP; a backlog of silent reports replayed on page load must leave room
 * for whatever the visitor writes themselves. The rest wait for later loads.
 */
const MAX_SILENT_PER_FLUSH = 4;

/**
 * Identifies one submission across every delivery attempt. The intake turns
 * `submissionId` into a Resend idempotency key, and stamps the email with
 * `submittedAt` instead of the arrival time, so a retry of a message that did
 * land (say, the response was lost to a timeout) is not delivered twice.
 */
export interface DeliveryMeta {
	submissionId?: string;
	submittedAt?: string;
	/** Set only on retries from the queue; labels the fallback email QUEUED. */
	queuedAt?: string;
}

function newSubmissionId(): string {
	return `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Builds the fallback form-service body from what the visitor actually
 * provided. Absent fields are left out rather than filled with stand-ins
 * ("convrtr user", "unspecified@convrtr.app", "none"), which made a missing
 * reply address look like a real one and hid what was really submitted.
 */
function formServiceBody(
	payload: FormPayload,
	queuedAt?: string,
): Record<string, unknown> {
	const subject = payload.subject?.trim();
	const body: Record<string, unknown> = {
		_subject: `[convrtr ${queuedAt ? "QUEUED " : ""}${payload.type.toUpperCase()}] ${payload.topicOrCategory}${subject ? `: ${subject}` : ""}`,
		type: payload.type,
		category: payload.topicOrCategory,
		message: payload.message,
		submitted_at: new Date().toISOString(),
	};
	if (subject) body.subject = subject;
	const name = payload.name?.trim();
	if (name) body.name = name;
	const email = payload.email?.trim();
	if (email) {
		body.email = email;
		body._replyto = email;
	}
	if (payload.rating !== undefined) body.rating = payload.rating;
	if (payload.recentError) body.recent_error = payload.recentError;
	if (payload.diagnosticReportMarkdown) {
		body.diagnostics = payload.diagnosticReportMarkdown;
	}
	if (queuedAt) body.queued_at = queuedAt;
	return body;
}

async function deliverToFormService(
	payload: FormPayload,
	queuedAt?: string,
): Promise<boolean> {
	const endpoint = process.env.NEXT_PUBLIC_FORM_ENDPOINT || DEFAULT_ENDPOINT;
	try {
		const res = await postWithTimeout(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify(formServiceBody(payload, queuedAt)),
		});
		return await isAcceptedByFormService(res);
	} catch {
		return false;
	}
}

/**
 * One delivery attempt: first-party Resend intake, then the form-service
 * fallback. True only when one of them confirmed acceptance. Never throws.
 */
export async function deliverToMaintainer(
	payload: FormPayload,
	meta: DeliveryMeta = {},
): Promise<boolean> {
	if (await postToResendIntake(payload, meta)) return true;
	return deliverToFormService(payload, meta.queuedAt);
}

/**
 * Dispatches form data. If online, posts to form service. If offline or error occurs,
 * queues locally and returns pre-filled mailto and markdown fallback.
 */
export async function dispatchFormSubmission(
	payload: FormPayload,
): Promise<DispatchResult> {
	const ticketMarkdown = buildTicketMarkdown(payload);
	const mailtoUrl = buildMailtoUrl(payload);
	const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;

	if (!isOnline) {
		const queued = enqueueSubmission(payload) !== null;
		return {
			success: true,
			mode: "offline_queued",
			queued,
			mailtoUrl,
			ticketMarkdown,
			message: queued
				? "DEVICE IS OFFLINE. Message saved on this device and sent automatically when you reconnect. You can also send it by email or copy the ticket."
				: "DEVICE IS OFFLINE AND THIS BROWSER BLOCKS LOCAL STORAGE. The message was not saved. Send it by email or copy the ticket.",
		};
	}

	// Outbox: save before sending, so closing the tab while the request is
	// in flight cannot lose the message. The send owns the saved copy until
	// it settles; flushes in other tabs leave it alone meanwhile.
	const saved = enqueueSubmission(payload, { sendingForMs: SEND_OWNERSHIP_MS });
	const delivered = await deliverToMaintainer(payload, {
		submissionId: saved?.queueId ?? newSubmissionId(),
		submittedAt: saved?.queuedAt ?? new Date().toISOString(),
	});

	if (delivered) {
		if (saved) removeQueuedSubmission(saved.queueId);
		return {
			success: true,
			mode: "online_transmitted",
			queued: false,
			mailtoUrl,
			ticketMarkdown,
			message:
				"TRANSMISSION SUCCESSFUL. Your message has been received by the project maintainer.",
		};
	}

	// Hand the saved copy to the retry queue right away.
	if (saved) releaseQueuedSubmission(saved.queueId);
	const queued = saved !== null;
	return {
		success: false,
		mode: "failed",
		queued,
		mailtoUrl,
		ticketMarkdown,
		message: queued
			? "DELIVERY FAILED. Message saved on this device and retried automatically. You can also send it by email or copy the ticket."
			: "DELIVERY FAILED AND THIS BROWSER BLOCKS LOCAL STORAGE. The message was not saved. Send it by email or copy the ticket.",
	};
}

function emitQueueChanged(): void {
	if (typeof window === "undefined") return;
	try {
		window.dispatchEvent(new Event(PENDING_QUEUE_EVENT));
	} catch {
		// Event construction unavailable; listeners also watch `storage`.
	}
}

/** Reads the queue, giving pre-id items from older builds a stable id. */
function readQueue(): QueuedSubmission[] {
	if (typeof window === "undefined") return [];
	try {
		const raw = localStorage.getItem(LOCAL_STORAGE_QUEUE_KEY);
		const parsed: unknown = raw ? JSON.parse(raw) : [];
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter(
				(item): item is Partial<QueuedSubmission> =>
					!!item && typeof item === "object",
			)
			.map((item, index) => ({
				...(item as QueuedSubmission),
				queueId:
					typeof item.queueId === "string"
						? item.queueId
						: `legacy-${item.queuedAt ?? "unknown"}-${index}`,
				queuedAt:
					typeof item.queuedAt === "string"
						? item.queuedAt
						: new Date(0).toISOString(),
			}));
	} catch {
		return [];
	}
}

function writeQueue(list: QueuedSubmission[]): boolean {
	if (typeof window === "undefined") return false;
	try {
		if (list.length === 0) {
			localStorage.removeItem(LOCAL_STORAGE_QUEUE_KEY);
		} else {
			localStorage.setItem(LOCAL_STORAGE_QUEUE_KEY, JSON.stringify(list));
		}
		emitQueueChanged();
		return true;
	} catch {
		return false;
	}
}

/**
 * Saves a submission for automatic retry. Returns the stored item, or null
 * when storage is unavailable so callers can say the message was NOT saved.
 */
export function enqueueSubmission(
	payload: FormPayload,
	options: { silent?: boolean; sendingForMs?: number } = {},
): QueuedSubmission | null {
	if (typeof window === "undefined") return null;
	const item: QueuedSubmission = {
		...payload,
		queueId: newSubmissionId(),
		queuedAt: new Date().toISOString(),
		...(options.silent ? { silent: true } : {}),
		...(options.sendingForMs
			? { sendingUntil: Date.now() + options.sendingForMs }
			: {}),
	};
	const list = [...readQueue(), item];
	if (list.length > MAX_QUEUED) {
		// Drop the oldest automatic tickets first; visitor-written messages
		// are only dropped once nothing automatic is left to make room.
		const overflow = list.length - MAX_QUEUED;
		const silentIds = list
			.filter((q) => q.silent && q.queueId !== item.queueId)
			.slice(0, overflow)
			.map((q) => q.queueId);
		const trimmed = list.filter((q) => !silentIds.includes(q.queueId));
		const stillOver = trimmed.length - MAX_QUEUED;
		const kept = stillOver > 0 ? trimmed.slice(stillOver) : trimmed;
		console.warn(
			`[form-dispatch] pending queue full; dropped ${list.length - kept.length} oldest item(s)`,
		);
		return writeQueue(kept) ? item : null;
	}
	return writeQueue(list) ? item : null;
}

/** Removes one delivered item (outbox pattern: persist, send, then remove). */
export function removeQueuedSubmission(queueId: string): void {
	const list = readQueue();
	const remaining = list.filter((q) => q.queueId !== queueId);
	if (remaining.length !== list.length) writeQueue(remaining);
}

/** Ends a direct send's ownership so the next flush retries the item. */
export function releaseQueuedSubmission(queueId: string): void {
	const list = readQueue();
	let changed = false;
	const next = list.map((q) => {
		if (q.queueId !== queueId || q.sendingUntil === undefined) return q;
		changed = true;
		const { sendingUntil: _sendingUntil, ...rest } = q;
		return rest;
	});
	if (changed) writeQueue(next);
}

function isBeingSent(item: QueuedSubmission, now = Date.now()): boolean {
	return item.sendingUntil !== undefined && item.sendingUntil > now;
}

export function getPendingQueue(): QueuedSubmission[] {
	return readQueue();
}

/**
 * Items the visitor wrote themselves that are waiting for a retry. Excludes
 * silent automatic tickets and anything a send is delivering right now.
 */
export function getVisiblePendingCount(): number {
	const now = Date.now();
	return readQueue().filter((q) => !q.silent && !isBeingSent(q, now)).length;
}

export interface FlushResult {
	flushedCount: number;
	/** Items still waiting after this flush (including any added meanwhile). */
	failedCount: number;
	/** Another tab holds the flush; this call sent nothing and failed nothing. */
	busy?: boolean;
}

let flushInFlight: Promise<FlushResult> | null = null;

/**
 * Retries every queued submission. Safe to call often: concurrent calls in
 * one tab share a single run, and the Web Locks API (where available) keeps
 * two tabs from delivering the same item twice.
 */
export function flushPendingSubmissions(): Promise<FlushResult> {
	if (!flushInFlight) {
		flushInFlight = runFlushWithLock().finally(() => {
			flushInFlight = null;
		});
	}
	return flushInFlight;
}

async function runFlushWithLock(): Promise<FlushResult> {
	const locks =
		typeof navigator !== "undefined"
			? (navigator as Navigator & { locks?: LockManager }).locks
			: undefined;
	if (locks?.request) {
		return locks.request(
			"convrtr-pending-flush",
			{ ifAvailable: true },
			async (lock) =>
				lock
					? runFlush()
					: { flushedCount: 0, failedCount: readQueue().length, busy: true },
		);
	}
	return runFlush();
}

async function runFlush(): Promise<FlushResult> {
	if (typeof window === "undefined") {
		return { flushedCount: 0, failedCount: 0 };
	}
	const snapshot = readQueue();
	if (!navigator.onLine || snapshot.length === 0) {
		return { flushedCount: 0, failedCount: snapshot.length };
	}

	const delivered = new Set<string>();
	const now = Date.now();
	let silentAttempts = 0;
	for (const item of snapshot) {
		// A direct send currently owns this item; leave it to that send.
		if (isBeingSent(item, now)) continue;
		if (item.silent) {
			if (silentAttempts >= MAX_SILENT_PER_FLUSH) continue;
			silentAttempts += 1;
		}
		const {
			queueId,
			queuedAt,
			silent: _silent,
			sendingUntil: _sendingUntil,
			...payload
		} = item;
		if (
			await deliverToMaintainer(payload, {
				submissionId: queueId,
				submittedAt: queuedAt,
				queuedAt,
			})
		) {
			delivered.add(queueId);
		}
	}

	// Re-read rather than writing the snapshot back: anything queued while
	// this flush was running must survive it.
	const remaining = readQueue().filter((q) => !delivered.has(q.queueId));
	if (delivered.size > 0) writeQueue(remaining);
	return { flushedCount: delivered.size, failedCount: remaining.length };
}

/**
 * Primary intake: first-party Resend endpoint (Vercel Function).
 *
 * Sends JSON metadata only — never file bytes. Returns true only on a
 * 2xx carrying `{ ok: true }`; every other outcome (404 in static preview,
 * 503 when the mail service is unconfigured, timeout, offline) falls through
 * so the caller can try the form service / local queue. Never throws.
 */
async function postToResendIntake(
	payload: FormPayload,
	meta: DeliveryMeta,
): Promise<boolean> {
	try {
		if (typeof fetch === "undefined") return false;
		const res = await postWithTimeout(
			apiUrl(RESEND_ENDPOINT),
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify({
					type: payload.type,
					topicOrCategory: payload.topicOrCategory,
					name: payload.name,
					email: payload.email,
					subject: payload.subject,
					message: payload.message,
					rating: payload.rating,
					recentError: payload.recentError,
					diagnosticReportMarkdown: payload.diagnosticReportMarkdown,
					submissionId: meta.submissionId,
					submittedAt: meta.submittedAt,
				}),
			},
			// The handler answers only after Resend accepted the maintainer
			// email and the sender's receipt; a cold start plus two API calls
			// can pass 8 s. Giving up early made a delivered message look
			// failed, so it was sent again through the fallback.
			15_000,
		);
		if (!res.ok) return false;
		// The handler answers `{ ok: true }` only after Resend accepted the
		// maintainer email. Requiring it means a host that serves a 200 HTML
		// fallback for an undeployed function can't pass for a delivery.
		const body = (await res.json().catch(() => null)) as {
			ok?: unknown;
		} | null;
		return body?.ok === true;
	} catch {
		return false;
	}
}
