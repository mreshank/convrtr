/**
 * /api/subscribers — admin view of the real subscriber list.
 *
 * Protected by ADMIN_API_SECRET (Bearer token, fail-closed). The list lives
 * in the Resend Audience (RESEND_AUDIENCE_ID); the admin dashboard used to
 * show its own browser's storage instead, which never held real sign-ups.
 *
 * GET  -> 200 { ok, contacts: [{ email, createdAt, unsubscribed }] }
 * POST { action: "add" | "unsubscribe" | "resubscribe" | "remove", email }
 *      -> 200 { ok }
 * 503 { error, audienceConfigured: false } when no audience is configured.
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
	checkRateLimit,
	getAudienceId,
	getClientIp,
	getResend,
	isValidEmail,
	listAudienceContacts,
	verifyAdminSecret,
} from "./_lib/mail.js";

const ACTIONS = new Set(["add", "unsubscribe", "resubscribe", "remove"]);

type ResendError = {
	name?: string;
	statusCode?: number | null;
	message?: string;
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
	// Subscriber addresses must never sit in a browser, CDN or service-worker
	// cache, where they would outlive the admin session and could be read
	// back without the secret.
	res.setHeader("Cache-Control", "no-store");
	if (req.method !== "GET" && req.method !== "POST") {
		res.setHeader("Allow", "GET, POST");
		return res.status(405).json({ error: "Method not allowed" });
	}
	if (!process.env.RESEND_API_KEY) {
		return res.status(503).json({ error: "Mail service not configured" });
	}
	if (!verifyAdminSecret(req)) {
		return res.status(401).json({ error: "Unauthorized" });
	}
	const ip = getClientIp(req);
	if (!checkRateLimit(`subscribers:${ip}`, 60, 60_000)) {
		return res.status(429).json({ error: "Rate limit exceeded" });
	}

	const audienceId = getAudienceId();
	if (!audienceId) {
		return res.status(503).json({
			error:
				"RESEND_AUDIENCE_ID is not configured; set it in the Vercel project environment",
			audienceConfigured: false,
		});
	}
	const resend = getResend();

	if (req.method === "GET") {
		const listed = await listAudienceContacts(resend, audienceId);
		if (listed.error) {
			console.error("[/api/subscribers] audience list rejected", listed.error);
			return res.status(502).json({ error: "Could not load subscribers" });
		}
		return res.status(200).json({
			ok: true,
			contacts: listed.contacts.map((c) => ({
				email: c.email,
				createdAt: c.created_at,
				unsubscribed: c.unsubscribed,
			})),
		});
	}

	const action = String(req.body?.action ?? "");
	const email = String(req.body?.email ?? "")
		.trim()
		.toLowerCase();
	if (!ACTIONS.has(action)) {
		return res.status(400).json({ error: "Invalid action" });
	}
	if (!isValidEmail(email)) {
		return res.status(400).json({ error: "Invalid email" });
	}

	let error: ResendError | null = null;
	if (action === "add") {
		({ error } = await resend.contacts.create({
			email,
			audienceId,
			unsubscribed: false,
		}));
	} else if (action === "remove") {
		({ error } = await resend.contacts.remove({ email, audienceId }));
	} else {
		({ error } = await resend.contacts.update({
			email,
			audienceId,
			unsubscribed: action === "unsubscribe",
		}));
	}

	if (error) {
		console.error(`[/api/subscribers] ${action} rejected`, {
			name: error.name,
			statusCode: error.statusCode,
			message: error.message,
		});
		return res
			.status(error.statusCode === 404 ? 404 : 502)
			.json({ error: error.message || `${action} failed` });
	}
	return res.status(200).json({ ok: true });
}
