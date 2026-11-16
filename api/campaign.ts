/**
 * POST /api/campaign — admin-only broadcast email.
 *
 * Protected by ADMIN_API_SECRET (Bearer token, fail-closed). Recipients are
 * computed here from the Resend Audience (every contact not unsubscribed).
 * The client cannot name recipients: an earlier version took the list from
 * the admin's browser storage, which held placeholder strangers and never
 * held real subscribers. No file bytes are ever accepted here.
 *
 * Body: { subject: string, bodyMarkdown: string, dryRun?: boolean }
 * - dryRun  -> 200 { ok, recipients }
 * - success -> 200 { ok, sent }
 * - partial -> 502 { error, sent, total, failedAtChunk } (do not blindly
 *   resend: chunks before `failedAtChunk` were delivered)
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
	checkRateLimit,
	escapeHtml,
	getAudienceId,
	getClientIp,
	getMailFrom,
	getResend,
	listAudienceContacts,
	listUnsubscribeHeaders,
	mailLayout,
	truncate,
	unsubscribeUrl,
	verifyAdminSecret,
} from "./_lib/mail.js";

const MAX_SUBJECT = 140;
const MAX_BODY = 20000;
/** Resend's batch endpoint accepts up to 100 messages per call. */
const CHUNK = 100;

function renderMarkdownLite(md: string): string {
	// Tiny safe renderer: paragraphs + line breaks only. Campaign bodies are
	// admin-authored; escaping first keeps this injection-safe by construction.
	return escapeHtml(md)
		.split(/\n{2,}/)
		.map((p) => `<p>${p.replace(/\n/g, "<br/>")}</p>`)
		.join("");
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	if (req.method !== "POST") {
		res.setHeader("Allow", "POST");
		return res.status(405).json({ error: "Method not allowed" });
	}
	if (!process.env.RESEND_API_KEY) {
		return res.status(503).json({ error: "Mail service not configured" });
	}
	if (!verifyAdminSecret(req)) {
		return res.status(401).json({ error: "Unauthorized" });
	}

	const ip = getClientIp(req);
	if (!checkRateLimit(`campaign:${ip}`, 5, 60_000)) {
		return res.status(429).json({ error: "Rate limit exceeded" });
	}

	const subject = truncate(String(req.body?.subject ?? "").trim(), MAX_SUBJECT);
	const bodyMarkdown = String(req.body?.bodyMarkdown ?? req.body?.body ?? "");
	const dryRun = req.body?.dryRun === true;

	// Validated on the dry run too: it is the first step of a send, and a
	// dry run that approves a campaign the real send then rejects would
	// tell the admin "confirm to dispatch" for something that cannot go.
	if (subject.length < 4) {
		return res.status(400).json({ error: "Subject too short" });
	}
	if (bodyMarkdown.trim().length < 4 || bodyMarkdown.length > MAX_BODY) {
		return res.status(400).json({ error: "Body must be 4-20000 characters" });
	}

	const audienceId = getAudienceId();
	if (!audienceId) {
		return res.status(503).json({
			error:
				"RESEND_AUDIENCE_ID is not configured; there is no subscriber list to send to",
			audienceConfigured: false,
		});
	}

	const resend = getResend();
	const listed = await listAudienceContacts(resend, audienceId);
	if (listed.error) {
		console.error("[/api/campaign] audience list rejected", listed.error);
		return res.status(502).json({ error: "Could not load subscribers" });
	}
	const recipients = [
		...new Set(
			listed.contacts
				.filter((c) => !c.unsubscribed)
				.map((c) => c.email.trim().toLowerCase()),
		),
	];

	if (dryRun) {
		return res.status(200).json({ ok: true, recipients: recipients.length });
	}
	if (recipients.length === 0) {
		return res.status(400).json({ error: "No active subscribers" });
	}

	const from = getMailFrom();
	const bodyHtml = renderMarkdownLite(truncate(bodyMarkdown, MAX_BODY));
	const bodyText = truncate(bodyMarkdown, MAX_BODY);

	const chunks: string[][] = [];
	for (let i = 0; i < recipients.length; i += CHUNK) {
		chunks.push(recipients.slice(i, i + CHUNK));
	}

	let sent = 0;
	for (const [index, chunk] of chunks.entries()) {
		const batch = chunk.map((to) => {
			const unsubscribe = unsubscribeUrl(to);
			return {
				from,
				to,
				subject,
				headers: listUnsubscribeHeaders(to),
				html: mailLayout({
					eyebrow: "CONVRTR // RELEASE DISPATCH",
					title: subject,
					bodyHtml: `${bodyHtml}<p style="font-size:11px;">Unsubscribe: <a href="${escapeHtml(unsubscribe)}">${escapeHtml(unsubscribe)}</a></p>`,
					footerNote:
						"You received this because you subscribed on convrtr.mreshank.com. Use the unsubscribe link above to stop these emails.",
				}),
				text: `${subject}\n\n${bodyText}\n\nUnsubscribe: ${unsubscribe}`,
			};
		});
		let failure: unknown = null;
		try {
			const result = await resend.batch.send(batch);
			if (result.error) failure = result.error;
		} catch (err) {
			failure = err;
		}
		if (failure) {
			console.error("[/api/campaign] batch rejected", {
				chunk: index,
				sent,
				total: recipients.length,
				failure,
			});
			return res.status(502).json({
				error: `Campaign stopped at chunk ${index + 1} of ${chunks.length}`,
				sent,
				total: recipients.length,
				failedAtChunk: index,
			});
		}
		sent += chunk.length;
	}

	return res.status(200).json({ ok: true, sent });
}
