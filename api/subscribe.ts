/**
 * POST /api/subscribe — release radar / newsletter subscribe.
 *
 * The server is the record of truth: the client shows success only after
 * this returns `{ ok: true }`. A subscriber is stored in the Resend Audience
 * (RESEND_AUDIENCE_ID); whenever that is not possible the maintainer inbox
 * gets a notification instead, so no sign-up is ever recorded nowhere.
 *
 * Body: { email: string, channels?: string[], source?: string }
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
	listUnsubscribeHeaders,
	mailLayout,
	SITE_ORIGIN,
	truncate,
	unsubscribeUrl,
} from "./_lib/mail.js";

const ALLOWED_CHANNELS = new Set([
	"extension",
	"ecosystem",
	"releases",
	"security",
]);
const DEFAULT_CHANNELS = ["extension", "ecosystem"];

type ResendError = {
	name?: string;
	statusCode?: number | null;
	message?: string;
};

function describe(error: ResendError): Record<string, unknown> {
	return {
		name: error.name,
		statusCode: error.statusCode,
		message: error.message,
	};
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	if (applyExtensionCors(req, res)) return;
	if (req.method !== "POST") {
		res.setHeader("Allow", "POST");
		return res.status(405).json({ error: "Method not allowed" });
	}
	if (!process.env.RESEND_API_KEY) {
		return res.status(503).json({ error: "Mail service not configured" });
	}

	const ip = getClientIp(req);
	if (!checkRateLimit(`subscribe:${ip}`, 10, 60_000)) {
		return res.status(429).json({ error: "Rate limit exceeded" });
	}

	const rawEmail = String(req.body?.email ?? "")
		.trim()
		.toLowerCase();
	if (!isValidEmail(rawEmail)) {
		return res.status(400).json({ error: "Invalid email" });
	}
	const rawChannels: unknown[] = Array.isArray(req.body?.channels)
		? (req.body.channels as unknown[])
		: [];
	const requested = [
		...new Set(
			rawChannels.map((c) => String(c)).filter((c) => ALLOWED_CHANNELS.has(c)),
		),
	].slice(0, 4);
	// One list drives both the response and the welcome email, so they can
	// never disagree about what the visitor signed up for.
	const channels = requested.length > 0 ? requested : DEFAULT_CHANNELS;
	const source = truncate(String(req.body?.source ?? "website"), 60);

	const from = getMailFrom();
	const channelList = channels.join(", ");

	try {
		const resend = getResend();

		// Resend's SDK resolves `{ error }` instead of throwing, so every result
		// below is checked explicitly; a try/catch alone never sees a rejection.
		let recordedInAudience = false;
		let audienceProblem = "RESEND_AUDIENCE_ID is not configured";
		const audienceId = getAudienceId();
		if (audienceId) {
			const { error: audienceError } = await resend.contacts.create({
				email: rawEmail,
				audienceId,
				unsubscribed: false,
			});
			if (audienceError) {
				audienceProblem = `audience sync rejected: ${audienceError.message ?? audienceError.name ?? "unknown"}`;
				console.error(
					"[/api/subscribe] audience sync rejected",
					describe(audienceError),
				);
			} else {
				recordedInAudience = true;
			}
		} else {
			console.error(`[/api/subscribe] ${audienceProblem}`);
		}

		const unsubscribe = unsubscribeUrl(rawEmail);
		const { error: welcomeError } = await resend.emails.send({
			from,
			to: rawEmail,
			subject: "Welcome to the convrtr release radar",
			headers: listUnsubscribeHeaders(rawEmail),
			html: mailLayout({
				eyebrow: "CONVRTR // SUBSCRIPTION CONFIRMED",
				title: "You are on the list",
				bodyHtml: `<p>Subscribed as <strong>${escapeHtml(rawEmail)}</strong> via <strong>${escapeHtml(source)}</strong>.</p>
        <p>Channels: <strong>${escapeHtml(channelList)}</strong></p>
        <p>You will receive extension changelogs, new WASM decoder drops, ecosystem releases, events, and product updates. No spam, no tracking pixels beyond Resend delivery basics.</p>
        <p style="font-size:11px;">Unsubscribe anytime: <a href="${escapeHtml(unsubscribe)}">${escapeHtml(unsubscribe)}</a></p>`,
				footerNote: `You received this because you subscribed on ${SITE_ORIGIN.replace("https://", "")}. Unsubscribe via the link above.`,
			}),
			text: `You are subscribed (${channelList}) via ${source}.\n\nUnsubscribe: ${unsubscribe}`,
		});

		if (welcomeError) {
			console.error(
				"[/api/subscribe] resend rejected welcome email",
				describe(welcomeError),
			);
			return res.status(502).json({ error: "Subscribe failed" });
		}

		if (!recordedInAudience) {
			// Without the audience the sign-up would exist only in the visitor's
			// own browser. The maintainer inbox becomes the record instead.
			const { error: noticeError } = await resend.emails.send({
				from,
				to: getMailTo(),
				subject: `[SUBSCRIBER] ${rawEmail} (not in audience)`,
				text: [
					`New subscriber: ${rawEmail}`,
					`Channels: ${channelList}`,
					`Source: ${source}`,
					`Date: ${new Date().toISOString()}`,
					"",
					`Not recorded in the Resend audience (${audienceProblem}).`,
					"Add this address to the audience by hand so campaigns reach it.",
				].join("\n"),
			});
			if (noticeError) {
				console.error(
					"[/api/subscribe] maintainer notice rejected",
					describe(noticeError),
				);
			}
		}

		return res.status(200).json({ ok: true, email: rawEmail, channels });
	} catch (err) {
		console.error("[/api/subscribe] resend error", err);
		return res.status(502).json({ error: "Subscribe failed" });
	}
}
