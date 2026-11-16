import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Contact } from "resend";
import { Resend } from "resend";

let resendSingleton: Resend | null = null;

export function getResend(): Resend {
	const apiKey = process.env.RESEND_API_KEY;
	if (!apiKey) {
		throw new Error("RESEND_API_KEY is not configured");
	}
	if (!resendSingleton) {
		resendSingleton = new Resend(apiKey);
	}
	return resendSingleton;
}

export function getMailFrom(): string {
	return (
		process.env.MAIL_FROM ??
		process.env.RESEND_FROM ??
		"hello@convrtr.mreshank.com"
	);
}

export function getMailTo(): string {
	return process.env.MAIL_TO ?? "contact@mreshank.com";
}

export function getAudienceId(): string | undefined {
	return process.env.RESEND_AUDIENCE_ID;
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(email: string): boolean {
	if (email.length > 254) return false;
	return EMAIL_RE.test(email.trim().toLowerCase());
}

export function truncate(input: string, max: number): string {
	if (input.length <= max) return input;
	return `${input.slice(0, max)}…`;
}

export function escapeHtml(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Minimal per-instance rate limiter for Vercel serverless.
 * Stateless across instances by design — this is best-effort abuse
 * protection on top of Resend's own limits, not a security boundary.
 */
const hits = new Map<string, number[]>();

export function checkRateLimit(
	key: string,
	limit = 10,
	windowMs = 60_000,
): boolean {
	const now = Date.now();
	const arr = hits.get(key) ?? [];
	const fresh = arr.filter((t) => now - t < windowMs);
	if (fresh.length >= limit) {
		hits.set(key, fresh);
		return false;
	}
	fresh.push(now);
	// Bound memory: drop the oldest keys when the map grows. The current
	// request is recorded either way; skipping it here let traffic past the
	// limit once the map was full.
	if (hits.size > 5000) {
		const oldest = [...hits.keys()].slice(0, 1000);
		for (const k of oldest) hits.delete(k);
	}
	hits.set(key, fresh);
	return true;
}

export function getClientIp(req: {
	headers?: Record<string, string | string[] | undefined>;
}): string {
	const h = req.headers ?? {};
	const forwarded = h["x-forwarded-for"];
	if (typeof forwarded === "string" && forwarded.length > 0) {
		return forwarded.split(",")[0]?.trim() ?? "unknown";
	}
	if (Array.isArray(forwarded) && forwarded.length > 0) {
		return forwarded[0]?.split(",")[0]?.trim() ?? "unknown";
	}
	const realIp = h["x-real-ip"];
	if (typeof realIp === "string" && realIp.length > 0) return realIp;
	return "unknown";
}

export function verifyAdminSecret(req: {
	headers?: Record<string, string | string[] | undefined>;
}): boolean {
	const secret = process.env.ADMIN_API_SECRET;
	// Fail closed: without a configured secret the campaign endpoint
	// must not send anything.
	if (!secret) return false;
	const h = req.headers ?? {};
	const auth = h.authorization ?? h.Authorization;
	const value = Array.isArray(auth) ? auth[0] : auth;
	if (typeof value !== "string") return false;
	const token = value.startsWith("Bearer ") ? value.slice(7) : value;
	if (token.length === 0) return false;
	// Compare fixed-length digests in constant time, so response timing
	// reveals neither the secret's length nor how much of a guess matched.
	const digest = (input: string) => createHash("sha256").update(input).digest();
	return timingSafeEqual(digest(token), digest(secret));
}

export function mailLayout(params: {
	eyebrow: string;
	title: string;
	bodyHtml: string;
	footerNote?: string;
}): string {
	const footer =
		params.footerNote ??
		"convrtr runs 100% client-side. This email never contains file contents — only the metadata you submitted.";
	return `<!doctype html><html><body style="font-family:ui-monospace,Menlo,Consolas,monospace;background:#000;color:#111; margin:0;padding:24px;">
<div style="max-width:640px;margin:0 auto;background:#fff;border:2px solid #000;padding:24px;">
<div style="font-size:11px;letter-spacing:0.12em;color:#555;">${escapeHtml(params.eyebrow)}</div>
<h1 style="font-size:20px;margin:8px 0 16px;">${escapeHtml(params.title)}</h1>
<div style="font-size:13px;line-height:1.6;">${params.bodyHtml}</div>
<hr style="border:none;border-top:1px solid #ddd;margin:24px 0 12px;" />
<div style="font-size:11px;color:#666;">${escapeHtml(footer)}<br/>convrtr · https://convrtr.mreshank.com</div>
</div></body></html>`;
}

export const SITE_ORIGIN = "https://convrtr.mreshank.com";

/**
 * Unsubscribe links carry an HMAC of the address so nobody can unsubscribe
 * someone else by editing the query string. The key is UNSUBSCRIBE_SECRET
 * when set; otherwise it derives from RESEND_API_KEY, which every mail path
 * already requires (rotating that key invalidates outstanding links, which
 * then fall back to the "write to the maintainer" page).
 */
function unsubscribeKey(): string | null {
	return process.env.UNSUBSCRIBE_SECRET || process.env.RESEND_API_KEY || null;
}

export function unsubscribeToken(email: string): string | null {
	const key = unsubscribeKey();
	if (!key) return null;
	return createHmac("sha256", key)
		.update(`unsubscribe:v1:${email.trim().toLowerCase()}`)
		.digest("base64url");
}

export function verifyUnsubscribeToken(email: string, token: unknown): boolean {
	if (typeof token !== "string" || token.length === 0) return false;
	const expected = unsubscribeToken(email);
	if (!expected) return false;
	const a = Buffer.from(token);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function unsubscribeUrl(email: string): string {
	const normalized = email.trim().toLowerCase();
	const token = unsubscribeToken(normalized) ?? "";
	return `${SITE_ORIGIN}/api/unsubscribe?email=${encodeURIComponent(normalized)}&token=${encodeURIComponent(token)}`;
}

/** RFC 2369 / RFC 8058 headers so mail clients offer one-click unsubscribe. */
export function listUnsubscribeHeaders(email: string): Record<string, string> {
	return {
		"List-Unsubscribe": `<${unsubscribeUrl(email)}>`,
		"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
	};
}

/** Chrome extension ids are 32 characters drawn from a-p. */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

/**
 * The extension's pages run on a chrome-extension:// origin and post to the
 * public site's functions cross-origin, which needs CORS (JSON bodies also
 * trigger a preflight). Returns true when it fully answered a preflight.
 */
export function applyExtensionCors(
	req: {
		method?: string;
		headers?: Record<string, string | string[] | undefined>;
	},
	res: {
		setHeader: (k: string, v: string) => unknown;
		status: (code: number) => { end: () => unknown };
	},
): boolean {
	const origin = req.headers?.origin;
	if (typeof origin === "string" && EXTENSION_ORIGIN.test(origin)) {
		res.setHeader("Access-Control-Allow-Origin", origin);
		res.setHeader("Vary", "Origin");
		res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
		res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept");
		res.setHeader("Access-Control-Max-Age", "86400");
	}
	if (req.method === "OPTIONS") {
		res.status(204).end();
		return true;
	}
	return false;
}

type ResendLike = Pick<Resend, "contacts">;

export type AudienceListResult =
	| { contacts: Contact[]; error?: undefined }
	| {
			contacts?: undefined;
			error: { name?: string; statusCode?: number | null; message?: string };
	  };

/** Every contact in the audience, following Resend's `after` cursor. */
export async function listAudienceContacts(
	resend: ResendLike,
	audienceId: string,
): Promise<AudienceListResult> {
	const contacts: Contact[] = [];
	let after: string | undefined;
	// 100 pages of 100 is far beyond this list's size; the bound only stops
	// a misbehaving cursor from looping forever.
	for (let page = 0; page < 100; page++) {
		const { data, error } = await resend.contacts.list(
			after ? { audienceId, limit: 100, after } : { audienceId, limit: 100 },
		);
		if (error) return { error };
		const batch = data?.data ?? [];
		contacts.push(...batch);
		if (!data?.has_more || batch.length === 0) break;
		after = batch[batch.length - 1]?.id;
		if (!after) break;
	}
	return { contacts };
}
