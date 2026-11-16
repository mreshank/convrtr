/**
 * /api/unsubscribe — signed, two-step unsubscribe.
 *
 * Links in every email carry `email` + an HMAC `token` (see `_lib/mail.ts`).
 *
 * - GET  ?email&token  -> confirmation page with a button. GET never changes
 *   anything, so mail scanners that pre-open links cannot unsubscribe people.
 * - POST email+token   -> unsubscribes. Accepts JSON, the confirmation
 *   page's form post, and RFC 8058 one-click posts from mail clients
 *   (`List-Unsubscribe=One-Click` body, email/token in the query string).
 * - POST email only    -> emails that address a signed link instead of acting,
 *   so nobody can unsubscribe someone else by typing their address.
 *
 * Resend's SDK resolves `{ error }` rather than throwing; every call is
 * checked, and a failure is reported as a failure, never as "unsubscribed".
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
	applyExtensionCors,
	checkRateLimit,
	escapeHtml,
	getAudienceId,
	getClientIp,
	getMailFrom,
	getMailTo,
	getResend,
	isValidEmail,
	SITE_ORIGIN,
	unsubscribeUrl,
	verifyUnsubscribeToken,
} from "./_lib/mail.js";

type UnsubscribeOutcome = "removed" | "not_listed" | "failed";

type ResendError = {
	name?: string;
	statusCode?: number | null;
	message?: string;
};

function logResendError(label: string, error: ResendError): void {
	console.error(`[/api/unsubscribe] ${label}`, {
		name: error.name,
		statusCode: error.statusCode,
		message: error.message,
	});
}

function isNotFound(error: ResendError): boolean {
	return error.statusCode === 404 || error.name === "not_found";
}

function page(title: string, bodyHtml: string): string {
	return (
		`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>` +
		`<body style="font-family:monospace;background:#000;color:#fff;padding:32px;max-width:640px;">` +
		`<h1>${escapeHtml(title)}</h1>${bodyHtml}` +
		`<p><a style="color:#fff;" href="${SITE_ORIGIN}/">Return to convrtr</a></p></body></html>`
	);
}

/** Per-instance memory of confirmation links sent to an address. */
const confirmationSentAt = new Map<string, number>();
const CONFIRMATION_WINDOW_MS = 15 * 60_000;

function confirmationRecentlySent(email: string): boolean {
	const sentAt = confirmationSentAt.get(email);
	return sentAt !== undefined && Date.now() - sentAt < CONFIRMATION_WINDOW_MS;
}

function recordConfirmationSent(email: string): void {
	if (confirmationSentAt.size > 5000) {
		for (const key of [...confirmationSentAt.keys()].slice(0, 1000)) {
			confirmationSentAt.delete(key);
		}
	}
	confirmationSentAt.set(email, Date.now());
}

function firstString(value: unknown): string {
	if (Array.isArray(value)) return String(value[0] ?? "");
	return value === undefined || value === null ? "" : String(value);
}

async function removeFromAudience(email: string): Promise<UnsubscribeOutcome> {
	const audienceId = getAudienceId();
	if (!audienceId) {
		console.error(
			"[/api/unsubscribe] RESEND_AUDIENCE_ID unset: no server-side list to remove from",
		);
		return "not_listed";
	}
	const resend = getResend();
	// Legacy audience path (RESEND_AUDIENCE_ID): remove by email, and fall
	// back to flagging the contact unsubscribed if removal is refused.
	const { error: removeError } = await resend.contacts.remove({
		email,
		audienceId,
	});
	if (!removeError) return "removed";
	if (isNotFound(removeError)) return "not_listed";
	logResendError("audience removal rejected", removeError);

	const { error: updateError } = await resend.contacts.update({
		email,
		audienceId,
		unsubscribed: true,
	});
	if (!updateError) return "removed";
	if (isNotFound(updateError)) return "not_listed";
	logResendError("audience unsubscribe flag rejected", updateError);
	return "failed";
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	if (applyExtensionCors(req, res)) return;
	if (req.method !== "GET" && req.method !== "POST") {
		res.setHeader("Allow", "GET, POST");
		return res.status(405).json({ error: "Method not allowed" });
	}

	const contentType = firstString(req.headers?.["content-type"]).toLowerCase();
	const body = (
		req.body && typeof req.body === "object" ? req.body : {}
	) as Record<string, unknown>;
	const isOneClick = firstString(body["List-Unsubscribe"]) === "One-Click";
	// Browsers (GET link, confirmation form) get HTML; API callers get JSON.
	const wantsHtml =
		req.method === "GET" ||
		isOneClick ||
		contentType.includes("application/x-www-form-urlencoded");

	const email = firstString(body.email ?? req.query?.email)
		.trim()
		.toLowerCase();
	const token = firstString(body.token ?? req.query?.token);

	const reply = (status: number, title: string, html: string, json: object) => {
		if (wantsHtml) {
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			return res.status(status).send(page(title, html));
		}
		return res.status(status).json(json);
	};

	if (!email || !isValidEmail(email)) {
		return reply(
			400,
			"INVALID UNSUBSCRIBE LINK",
			"<p>The link is missing a valid email address.</p>",
			{ error: "Invalid email" },
		);
	}

	if (!process.env.RESEND_API_KEY) {
		return reply(
			503,
			"MAIL SERVICE NOT CONFIGURED",
			`<p>Write to ${escapeHtml(getMailTo())} and you will be removed by hand.</p>`,
			{ error: "Mail service not configured" },
		);
	}

	const ip = getClientIp(req);
	if (!checkRateLimit(`unsubscribe:${ip}`, 20, 60_000)) {
		return reply(
			429,
			"TOO MANY REQUESTS",
			"<p>Wait a minute and try again.</p>",
			{ error: "Rate limit exceeded" },
		);
	}

	const tokenValid = verifyUnsubscribeToken(email, token);

	if (req.method === "GET") {
		if (!tokenValid) {
			return reply(
				403,
				"LINK NOT VALID",
				`<p>This unsubscribe link is invalid or has expired. Write to ${escapeHtml(getMailTo())} and ${escapeHtml(email)} will be removed by hand.</p>`,
				{ error: "Invalid token" },
			);
		}
		return reply(
			200,
			"CONFIRM UNSUBSCRIBE",
			`<p>Stop all convrtr email to <strong>${escapeHtml(email)}</strong>?</p>` +
				`<form method="post" action="/api/unsubscribe">` +
				`<input type="hidden" name="email" value="${escapeHtml(email)}">` +
				`<input type="hidden" name="token" value="${escapeHtml(token)}">` +
				`<button type="submit" style="font-family:monospace;padding:12px 20px;background:#fff;color:#000;border:none;cursor:pointer;">UNSUBSCRIBE ➔</button>` +
				`</form>`,
			{ ok: true },
		);
	}

	if (!tokenValid) {
		if (token) {
			return reply(
				403,
				"LINK NOT VALID",
				`<p>This unsubscribe link is invalid or has expired. Write to ${escapeHtml(getMailTo())} and you will be removed by hand.</p>`,
				{ error: "Invalid token" },
			);
		}
		// No token: prove ownership of the address before acting on it. The
		// response is identical whether or not the address is subscribed.
		const checkInbox = () =>
			reply(
				202,
				"CHECK YOUR INBOX",
				`<p>A confirmation link was sent to ${escapeHtml(email)}.</p>`,
				{ ok: true, confirmationSent: true },
			);
		// Anyone can name any address here, so one address gets at most one
		// confirmation per window: the endpoint cannot be used to flood an
		// inbox. A repeat gets the same answer; the first link still works.
		if (confirmationRecentlySent(email)) return checkInbox();
		const link = unsubscribeUrl(email);
		const { error: linkError } = await getResend().emails.send({
			from: getMailFrom(),
			to: email,
			subject: "Confirm unsubscribe from convrtr",
			text: `Someone asked to stop convrtr email to ${email}.\n\nConfirm here: ${link}\n\nIf this was not you, ignore this message.`,
		});
		if (!linkError) recordConfirmationSent(email);
		if (linkError) {
			logResendError("confirmation link email rejected", linkError);
			return reply(
				502,
				"UNSUBSCRIBE NOT COMPLETED",
				`<p>The confirmation email could not be sent. Write to ${escapeHtml(getMailTo())} and you will be removed by hand.</p>`,
				{ error: "Unsubscribe failed" },
			);
		}
		return checkInbox();
	}

	let outcome: UnsubscribeOutcome;
	try {
		outcome = await removeFromAudience(email);
	} catch (err) {
		console.error("[/api/unsubscribe] audience request threw", err);
		outcome = "failed";
	}

	if (outcome === "failed") {
		return reply(
			502,
			"UNSUBSCRIBE NOT COMPLETED",
			`<p>${escapeHtml(email)} could not be removed right now. Retry the link later, or write to ${escapeHtml(getMailTo())} and you will be removed by hand.</p>`,
			{ error: "Unsubscribe failed" },
		);
	}

	const resend = getResend();
	if (outcome === "not_listed") {
		// Sign-ups the audience could not record were sent to the maintainer
		// inbox instead (see /api/subscribe), so the removal must go there too.
		const { error: noticeError } = await resend.emails.send({
			from: getMailFrom(),
			to: getMailTo(),
			subject: `[UNSUBSCRIBE] ${email} (not in audience)`,
			text: `${email} unsubscribed on ${new Date().toISOString()} but is not in the Resend audience. Remove it from any list kept by hand.`,
		});
		if (noticeError) {
			logResendError("maintainer notice rejected", noticeError);
		}
	}

	const { error: confirmError } = await resend.emails.send({
		from: getMailFrom(),
		to: email,
		subject: "Unsubscribed from convrtr",
		text: `You have been unsubscribed (${email}). Resubscribe anytime at ${SITE_ORIGIN}/#extension-waitlist`,
	});
	if (confirmError) {
		logResendError("confirmation email rejected", confirmError);
	}

	return reply(
		200,
		"UNSUBSCRIBED",
		`<p>${escapeHtml(email)} removed from convrtr mail.</p>`,
		{ ok: true, email },
	);
}
