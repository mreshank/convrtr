"use client";

import { useUser } from "@clerk/react";
import Link from "next/link";
import { type CSSProperties, useCallback, useEffect, useState } from "react";
import { CATEGORIES, TOOLS } from "@/core/registry";
import { supportedFormats } from "@/core/registry/stats";
import {
	hasLocalAdminOverride,
	isSuperAdminUser,
	SUPER_ADMIN_EMAILS,
	verifyAdminPasskey,
} from "@/lib/admin-auth";
import {
	type BroadcastLevel,
	type BroadcastMessage,
	type BroadcastTarget,
	type BroadcastType,
	buildPublishSnippet,
	createDraftBroadcast,
	deleteDraftBroadcast,
	getDraftBroadcasts,
	PUBLISHED_BROADCASTS,
	toggleDraftPreview,
} from "@/lib/broadcasts";
import {
	buildAutoTicketMarkdown,
	clearTickets,
	getTickets,
	type SupportTicket,
} from "@/lib/support-tickets";

type AdminTab =
	| "kpis"
	| "subscribers"
	| "broadcasts"
	| "extension"
	| "campaigns"
	| "tickets"
	| "audit";

const ADMIN_SECRET_KEY = "convrtr_admin_api_secret";

/** One contact in the Resend audience, as `GET /api/subscribers` returns it. */
export interface AudienceContact {
	email: string;
	createdAt: string;
	unsubscribed: boolean;
}

/**
 * The subscriber roster comes from the server, never from this browser's
 * storage. Earlier builds listed (and mailed) whatever localStorage held,
 * which was placeholder strangers plus the admin's own test entries and
 * never a single real visitor's address.
 */
export type RosterState =
	| { kind: "idle" }
	| { kind: "no-secret" }
	| { kind: "loading" }
	| { kind: "ready"; contacts: AudienceContact[] }
	| { kind: "unauthorized" }
	| { kind: "no-audience"; message: string }
	| { kind: "error"; message: string };

export interface AdminResponse {
	/** HTTP status; 0 when the request never got a response. */
	status: number;
	data: Record<string, unknown>;
}

type Notice = { type: "success" | "error"; text: string };

function errorText(data: Record<string, unknown>, fallback: string): string {
	return typeof data.error === "string" && data.error.trim()
		? data.error
		: fallback;
}

function isAudienceContact(value: unknown): value is AudienceContact {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return typeof v.email === "string" && typeof v.unsubscribed === "boolean";
}

/** Authenticated call to an admin endpoint. Never throws. */
export async function adminRequest(
	path: string,
	secret: string,
	body?: Record<string, unknown>,
): Promise<AdminResponse> {
	try {
		const res = await fetch(path, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${secret.trim()}`,
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const parsed: unknown = await res.json().catch(() => null);
		return {
			status: res.status,
			data:
				parsed && typeof parsed === "object"
					? (parsed as Record<string, unknown>)
					: {},
		};
	} catch {
		return { status: 0, data: {} };
	}
}

export function rosterFromResponse({
	status,
	data,
}: AdminResponse): RosterState {
	if (status === 200 && data.ok === true && Array.isArray(data.contacts)) {
		return {
			kind: "ready",
			contacts: data.contacts.filter(isAudienceContact).map((c) => ({
				email: c.email,
				createdAt: typeof c.createdAt === "string" ? c.createdAt : "",
				unsubscribed: c.unsubscribed,
			})),
		};
	}
	if (status === 401) return { kind: "unauthorized" };
	if (status === 503 && data.audienceConfigured === false) {
		return {
			kind: "no-audience",
			message: errorText(data, "RESEND_AUDIENCE_ID is not configured"),
		};
	}
	if (status === 0) {
		return {
			kind: "error",
			message: "NETWORK ERROR — /api/subscribers did not respond",
		};
	}
	return { kind: "error", message: errorText(data, `HTTP ${status}`) };
}

export function describeRoster(roster: RosterState): string {
	switch (roster.kind) {
		case "ready": {
			const active = roster.contacts.filter((c) => !c.unsubscribed).length;
			return `CONNECTED // ${active} ACTIVE, ${roster.contacts.length - active} UNSUBSCRIBED IN THE RESEND AUDIENCE`;
		}
		case "idle":
		case "loading":
			return "LOADING THE RESEND AUDIENCE…";
		case "no-secret":
			return "NOT CONNECTED — PASTE ADMIN_API_SECRET TO LOAD THE REAL SUBSCRIBER LIST.";
		case "unauthorized":
			return "ADMIN_API_SECRET REJECTED (401) — CHECK THE VALUE SET IN VERCEL.";
		case "no-audience":
			return "RESEND_AUDIENCE_ID IS NOT SET IN VERCEL — THE SERVER HAS NO SUBSCRIBER LIST TO READ OR MAIL. SET IT AND REDEPLOY.";
		case "error":
			return `AUDIENCE LOAD FAILED: ${roster.message}`;
	}
}

export interface CampaignOutcome {
	type: "success" | "error";
	text: string;
	/** Messages Resend accepted; null when the server reported none. */
	sent: number | null;
}

export function describeCampaignResult({
	status,
	data,
}: AdminResponse): CampaignOutcome {
	const sent = typeof data.sent === "number" ? data.sent : null;
	if (status === 200 && data.ok === true) {
		return {
			type: "success",
			text:
				sent === null
					? "DISPATCH ACCEPTED — THE SERVER REPORTED NO SENT COUNT."
					: `DISPATCHED VIA RESEND TO ${sent} RECIPIENTS.`,
			sent,
		};
	}
	if (status === 502 && sent !== null) {
		const total = typeof data.total === "number" ? data.total : "?";
		// The server reports a 0-based chunk index; chunks hold 100 recipients.
		const chunk =
			typeof data.failedAtChunk === "number" ? data.failedAtChunk + 1 : "?";
		return {
			type: "error",
			text: `PARTIAL DISPATCH: SENT ${sent} OF ${total}, FAILED AT CHUNK ${chunk}. DO NOT RESEND BLINDLY — RECIPIENTS IN EARLIER CHUNKS ALREADY HAVE THIS EMAIL.`,
			sent,
		};
	}
	if (status === 401) {
		return {
			type: "error",
			text: "UNAUTHORIZED — ADMIN_API_SECRET REJECTED.",
			sent: null,
		};
	}
	if (status === 0) {
		return {
			type: "error",
			text: "NETWORK ERROR — /api/campaign DID NOT RESPOND. NOTHING IS CONFIRMED SENT.",
			sent: null,
		};
	}
	return {
		type: "error",
		text: errorText(data, `DISPATCH FAILED (HTTP ${status})`),
		sent,
	};
}

function csvCell(value: string): string {
	return `"${value.replace(/"/g, '""')}"`;
}

export function contactsToCSV(contacts: AudienceContact[]): string {
	const rows = contacts.map((c) =>
		[c.email, c.unsubscribed ? "unsubscribed" : "active", c.createdAt]
			.map(csvCell)
			.join(","),
	);
	return ["Email,Status,CreatedAt", ...rows].join("\n");
}

function downloadText(text: string, type: string, filename: string): void {
	const blob = new Blob([text], { type });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.setAttribute("download", filename);
	document.body.appendChild(link);
	link.click();
	document.body.removeChild(link);
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const monoText: CSSProperties = {
	fontFamily: "var(--font-mono)",
	fontSize: "var(--mono-size)",
};

const panelStyle: CSSProperties = {
	borderWidth: "var(--rule-width)",
	borderStyle: "solid",
	borderColor: "var(--rule)",
	backgroundColor: "var(--surface)",
};

const fieldStyle: CSSProperties = {
	...monoText,
	padding: "calc(var(--space-base) / 2) var(--space-base)",
	borderWidth: "var(--rule-width)",
	borderStyle: "solid",
	borderColor: "var(--rule)",
	backgroundColor: "var(--ground)",
	color: "var(--ink)",
	outline: "none",
};

const pillButtonStyle: CSSProperties = {
	...monoText,
	padding: "calc(var(--space-base) / 2) var(--space-base)",
	borderRadius: "var(--radius-pill)",
	borderWidth: "var(--rule-width)",
	borderStyle: "solid",
	borderColor: "var(--rule)",
	backgroundColor: "var(--surface)",
	color: "var(--ink)",
	cursor: "pointer",
};

const primaryButtonStyle: CSSProperties = {
	...monoText,
	padding: "calc(var(--space-base) / 2) var(--gap-sm)",
	borderRadius: "var(--radius-pill)",
	backgroundColor: "var(--ink)",
	color: "var(--ground)",
	fontWeight: 600,
	border: "none",
	cursor: "pointer",
	textTransform: "uppercase",
};

const textButtonStyle: CSSProperties = {
	...monoText,
	background: "transparent",
	border: "none",
	color: "var(--ink-muted)",
	cursor: "pointer",
	padding: 0,
};

const metaLabelStyle: CSSProperties = {
	color: "var(--ink-muted)",
	fontSize: "var(--mono-size)",
	display: "block",
	marginBottom: "calc(var(--space-base) / 4)",
};

function noticeStyle(type: Notice["type"]): CSSProperties {
	return {
		...monoText,
		padding: "calc(var(--space-base) / 2) var(--space-base)",
		borderWidth: "var(--rule-width)",
		borderStyle: "solid",
		borderColor: type === "success" ? "var(--accent)" : "var(--rule-strong)",
		color: type === "success" ? "var(--accent)" : "var(--ink)",
	};
}

export function AdminDashboardPage() {
	const { isSignedIn, user, isLoaded } = useUser();
	const [localOverride, setLocalOverride] = useState(false);
	const [passkeyInput, setPasskeyInput] = useState("");
	const [activeTab, setActiveTab] = useState<AdminTab>("kpis");

	// Server access: every audience and campaign call carries this secret.
	const [adminSecret, setAdminSecret] = useState("");

	// Subscribers: the Resend audience, loaded from the server.
	const [roster, setRoster] = useState<RosterState>({ kind: "idle" });
	const [rosterNotice, setRosterNotice] = useState<Notice | null>(null);
	const [pendingEmail, setPendingEmail] = useState<string | null>(null);
	const [subSearch, setSubSearch] = useState("");
	const [newSubEmail, setNewSubEmail] = useState("");

	// Broadcast drafts: composed and previewed in this browser only.
	const [drafts, setDrafts] = useState<BroadcastMessage[]>([]);
	const [openSnippetId, setOpenSnippetId] = useState<string | null>(null);
	const [snippetNotice, setSnippetNotice] = useState<string | null>(null);
	const [newBcType, setNewBcType] = useState<BroadcastType>("banner");
	const [newBcLevel, setNewBcLevel] = useState<BroadcastLevel>("accent");
	const [newBcTarget, setNewBcTarget] = useState<BroadcastTarget>("all");
	const [newBcTitle, setNewBcTitle] = useState("");
	const [newBcContent, setNewBcContent] = useState("");
	const [newBcCtaLabel, setNewBcCtaLabel] = useState("");
	const [newBcCtaHref, setNewBcCtaHref] = useState("");

	// Email campaign: dry run first, then an explicit confirmed send.
	const [campaignSubject, setCampaignSubject] = useState("");
	const [campaignBody, setCampaignBody] = useState("");
	const [campaignBusy, setCampaignBusy] = useState<
		"idle" | "checking" | "sending"
	>("idle");
	const [campaignPrepared, setCampaignPrepared] = useState<{
		recipients: number;
		subject: string;
		body: string;
	} | null>(null);
	const [campaignStatus, setCampaignStatus] = useState<Notice | null>(null);
	const [campaignLogs, setCampaignLogs] = useState<
		Array<{
			date: string;
			subject: string;
			recipients: number;
			outcome: "SENT" | "PARTIAL";
		}>
	>([]);

	// Session action log (this tab only, not persisted)
	const [auditLogs, setAuditLogs] = useState<
		Array<{ timestamp: string; action: string; actor: string }>
	>([]);

	// Support tickets filed from this browser (auto failures + visitor tickets)
	const [tickets, setTickets] = useState<SupportTicket[]>([]);
	const [expandedTicketId, setExpandedTicketId] = useState<string | null>(null);

	const refreshLocal = useCallback(() => {
		setDrafts(getDraftBroadcasts());
		setTickets(getTickets());
	}, []);

	const loadRoster = useCallback(async (secret: string) => {
		if (!secret.trim()) {
			setRoster({ kind: "no-secret" });
			return;
		}
		setRoster({ kind: "loading" });
		setRoster(
			rosterFromResponse(await adminRequest("/api/subscribers", secret)),
		);
	}, []);

	useEffect(() => {
		setLocalOverride(hasLocalAdminOverride());
		refreshLocal();
		let saved = "";
		try {
			saved = sessionStorage.getItem(ADMIN_SECRET_KEY) ?? "";
		} catch {
			// Storage unavailable
		}
		if (saved) {
			setAdminSecret(saved);
			void loadRoster(saved);
		} else {
			setRoster({ kind: "no-secret" });
		}

		setAuditLogs([
			{
				timestamp: new Date().toISOString(),
				action: "Admin session initialized",
				actor: "system",
			},
		]);
	}, [refreshLocal, loadRoster]);

	const isSuperAdmin =
		localOverride || (isLoaded && isSignedIn && isSuperAdminUser(user));

	const userEmail =
		user?.primaryEmailAddress?.emailAddress ??
		(localOverride ? "admin@mreshank.com [Emergency Passkey]" : "Anonymous");

	const handlePasskeySubmit = (e: React.FormEvent) => {
		e.preventDefault();
		if (verifyAdminPasskey(passkeyInput)) {
			setLocalOverride(true);
			setPasskeyInput("");
			logAction("Emergency super admin passkey verified");
		}
	};

	const logAction = (action: string) => {
		setAuditLogs((prev) => [
			{
				timestamp: new Date().toISOString(),
				action,
				actor: userEmail,
			},
			...prev.slice(0, 49),
		]);
	};

	const handleConnect = (e: React.FormEvent) => {
		e.preventDefault();
		const secret = adminSecret.trim();
		try {
			if (secret) sessionStorage.setItem(ADMIN_SECRET_KEY, secret);
			else sessionStorage.removeItem(ADMIN_SECRET_KEY);
		} catch {
			// Storage unavailable; the secret still lives in this tab's state.
		}
		void loadRoster(secret);
		logAction(
			secret ? "Connected admin API session" : "Cleared admin API secret",
		);
	};

	const runSubscriberAction = async (
		action: "add" | "unsubscribe" | "resubscribe" | "remove",
		email: string,
	): Promise<boolean> => {
		if (!adminSecret.trim()) {
			setRosterNotice({
				type: "error",
				text: "ADMIN_API_SECRET REQUIRED — CONNECT ABOVE FIRST.",
			});
			return false;
		}
		setPendingEmail(email);
		setRosterNotice(null);
		const res = await adminRequest("/api/subscribers", adminSecret, {
			action,
			email,
		});
		setPendingEmail(null);
		if (res.status === 200 && res.data.ok === true) {
			setRosterNotice({
				type: "success",
				text: `${action.toUpperCase()} CONFIRMED BY SERVER: ${email}`,
			});
			logAction(`Subscriber ${action}: ${email}`);
			void loadRoster(adminSecret);
			return true;
		}
		const reason =
			res.status === 401
				? "UNAUTHORIZED — ADMIN_API_SECRET REJECTED"
				: res.status === 0
					? "NETWORK ERROR — NO RESPONSE"
					: errorText(res.data, `HTTP ${res.status}`);
		setRosterNotice({
			type: "error",
			text: `${action.toUpperCase()} FAILED FOR ${email}: ${reason}`,
		});
		logAction(`Subscriber ${action} FAILED: ${email} (${reason})`);
		return false;
	};

	const handleAddSubscriber = async (e: React.FormEvent) => {
		e.preventDefault();
		const email = newSubEmail.trim().toLowerCase();
		if (!email) return;
		if (await runSubscriberAction("add", email)) setNewSubEmail("");
	};

	const handleExportCSV = () => {
		if (roster.kind !== "ready") return;
		downloadText(
			contactsToCSV(roster.contacts),
			"text/csv;charset=utf-8;",
			`convrtr-subscribers-${Date.now()}.csv`,
		);
		logAction(`Exported ${roster.contacts.length} subscribers to CSV`);
	};

	const handleExportJSON = () => {
		if (roster.kind !== "ready") return;
		downloadText(
			JSON.stringify(roster.contacts, null, 2),
			"application/json",
			`convrtr-subscribers-${Date.now()}.json`,
		);
		logAction(`Exported ${roster.contacts.length} subscribers to JSON`);
	};

	const handleCreateBroadcast = (e: React.FormEvent) => {
		e.preventDefault();
		if (!newBcTitle.trim() || !newBcContent.trim()) return;
		const draft = createDraftBroadcast({
			type: newBcType,
			title: newBcTitle,
			content: newBcContent,
			level: newBcLevel,
			target: newBcTarget,
			active: true,
			cta: newBcCtaLabel
				? { label: newBcCtaLabel, href: newBcCtaHref || "#" }
				: undefined,
			dismissible: true,
		});
		setNewBcTitle("");
		setNewBcContent("");
		setNewBcCtaLabel("");
		setNewBcCtaHref("");
		refreshLocal();
		setOpenSnippetId(draft.id);
		setSnippetNotice(null);
		logAction(`Created broadcast draft: ${draft.title}`);
	};

	const handleToggleDraft = (id: string) => {
		toggleDraftPreview(id);
		refreshLocal();
		logAction(`Toggled draft preview: ${id}`);
	};

	const handleDeleteDraft = (id: string) => {
		deleteDraftBroadcast(id);
		refreshLocal();
		if (openSnippetId === id) setOpenSnippetId(null);
		logAction(`Deleted broadcast draft: ${id}`);
	};

	const handleCopySnippet = async (draft: BroadcastMessage) => {
		setOpenSnippetId(draft.id);
		try {
			await navigator.clipboard.writeText(buildPublishSnippet(draft));
			setSnippetNotice(
				"SNIPPET COPIED — PASTE IT INTO PUBLISHED_BROADCASTS IN src/lib/broadcasts.ts AND DEPLOY.",
			);
		} catch {
			setSnippetNotice(
				"CLIPBOARD UNAVAILABLE — SELECT THE SNIPPET BELOW AND COPY IT BY HAND.",
			);
		}
		logAction(`Copied publish snippet: ${draft.title}`);
	};

	const campaignSubjectValue = campaignSubject.trim();
	const campaignBodyValue = campaignBody.trim();
	const campaignIsPrepared =
		campaignPrepared !== null &&
		campaignPrepared.subject === campaignSubjectValue &&
		campaignPrepared.body === campaignBodyValue;

	const handleSendCampaign = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!campaignSubjectValue || !campaignBodyValue || campaignBusy !== "idle")
			return;
		if (!adminSecret.trim()) {
			setCampaignStatus({
				type: "error",
				text: "ADMIN_API_SECRET REQUIRED — CONNECT ABOVE FIRST.",
			});
			return;
		}

		// Step one: dry run. The server counts the real audience; nothing sends.
		if (!campaignIsPrepared) {
			setCampaignBusy("checking");
			setCampaignStatus(null);
			const res = await adminRequest("/api/campaign", adminSecret, {
				subject: campaignSubjectValue,
				bodyMarkdown: campaignBodyValue,
				dryRun: true,
			});
			setCampaignBusy("idle");
			if (
				res.status === 200 &&
				res.data.ok === true &&
				typeof res.data.recipients === "number"
			) {
				setCampaignPrepared({
					recipients: res.data.recipients,
					subject: campaignSubjectValue,
					body: campaignBodyValue,
				});
				setCampaignStatus({
					type: "success",
					text: `DRY RUN: ${res.data.recipients} ACTIVE RECIPIENTS IN THE RESEND AUDIENCE. NOTHING SENT YET — CONFIRM TO DISPATCH.`,
				});
			} else {
				setCampaignPrepared(null);
				setCampaignStatus({
					type: "error",
					text:
						res.status === 200
							? "DRY RUN FAILED — THE SERVER REPORTED NO RECIPIENT COUNT."
							: describeCampaignResult(res).text,
				});
			}
			return;
		}

		// Step two: the confirmed send.
		setCampaignBusy("sending");
		setCampaignStatus(null);
		const res = await adminRequest("/api/campaign", adminSecret, {
			subject: campaignSubjectValue,
			bodyMarkdown: campaignBodyValue,
		});
		setCampaignBusy("idle");
		setCampaignPrepared(null);
		const outcome = describeCampaignResult(res);
		setCampaignStatus({ type: outcome.type, text: outcome.text });
		if (outcome.type === "success" || (outcome.sent ?? 0) > 0) {
			setCampaignLogs((prev) => [
				{
					date: new Date().toISOString(),
					subject: campaignSubjectValue,
					recipients: outcome.sent ?? 0,
					outcome: outcome.type === "success" ? "SENT" : "PARTIAL",
				},
				...prev,
			]);
		}
		logAction(
			outcome.type === "success"
				? `Dispatched Resend campaign "${campaignSubjectValue}" to ${outcome.sent ?? "an unreported number of"} recipients`
				: `Campaign dispatch failed: ${outcome.text}`,
		);
		if (outcome.type === "success") {
			setCampaignSubject("");
			setCampaignBody("");
		}
	};

	// -------------------------------------------------------------
	// ACCESS DENIED VIEW
	// -------------------------------------------------------------
	if (!isSuperAdmin) {
		return (
			<div
				style={{
					maxWidth: "var(--max-width)",
					margin: "0 auto",
					padding: "var(--gap-lg) var(--gap-md)",
					display: "flex",
					flexDirection: "column",
					gap: "var(--gap-md)",
				}}
			>
				<div
					style={{
						borderWidth: "var(--rule-width)",
						borderStyle: "solid",
						borderColor: "var(--rule-strong)",
						backgroundColor: "var(--surface)",
						padding: "var(--gap-md)",
						display: "flex",
						flexDirection: "column",
						gap: "var(--space-base)",
					}}
				>
					<span
						className="meta"
						style={{
							color: "var(--accent)",
							fontSize: "var(--mono-size)",
							letterSpacing: "0.1em",
							textTransform: "uppercase",
						}}
					>
						SECURITY CLEARANCE {"//"} 403 ACCESS DENIED
					</span>
					<h1
						style={{
							fontSize: "var(--headline-size)",
							letterSpacing: "var(--headline-tracking)",
							fontWeight: 400,
							margin: 0,
							color: "var(--ink)",
						}}
					>
						Super Admin Clearance Required
					</h1>
					<p
						style={{
							color: "var(--ink-muted)",
							fontSize: "var(--body-size)",
							lineHeight: 1.6,
							margin: 0,
							maxWidth: "65ch",
						}}
					>
						This control center is restricted exclusively to authorized security
						officers:{" "}
						<strong style={{ color: "var(--ink)" }}>
							{SUPER_ADMIN_EMAILS.join(", ")}
						</strong>
						.
					</p>

					<div
						style={{
							display: "flex",
							gap: "var(--gap-sm)",
							marginTop: "var(--space-base)",
							flexWrap: "wrap",
						}}
					>
						<Link
							href="/auth"
							style={{
								display: "inline-flex",
								alignItems: "center",
								padding: "var(--space-base) var(--gap-md)",
								borderRadius: "var(--radius-pill)",
								backgroundColor: "var(--ink)",
								color: "var(--ground)",
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
								fontWeight: 600,
								textTransform: "uppercase",
								textDecoration: "none",
								letterSpacing: "0.08em",
							}}
						>
							Sign In with Super Admin Account ➔
						</Link>
						<Link
							href="/"
							style={{
								display: "inline-flex",
								alignItems: "center",
								padding: "var(--space-base) var(--gap-md)",
								borderRadius: "var(--radius-pill)",
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								color: "var(--ink)",
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
								textTransform: "uppercase",
								textDecoration: "none",
								letterSpacing: "0.08em",
							}}
						>
							Return to Home
						</Link>
					</div>

					{/* Emergency/Local Passkey Form */}
					<form
						onSubmit={handlePasskeySubmit}
						style={{
							marginTop: "var(--gap-md)",
							borderTopWidth: "var(--rule-width)",
							borderTopStyle: "solid",
							borderTopColor: "var(--rule)",
							paddingTop: "var(--gap-sm)",
							display: "flex",
							flexDirection: "column",
							gap: "calc(var(--space-base) / 2)",
							maxWidth: "40ch",
						}}
					>
						<span
							className="meta"
							style={{
								color: "var(--ink-muted)",
								fontSize: "var(--mono-size)",
							}}
						>
							DEVELOPER OFFLINE OVERRIDE:
						</span>
						<div style={{ display: "flex", gap: "var(--space-base)" }}>
							<input
								type="password"
								placeholder="Enter master admin passkey"
								value={passkeyInput}
								onChange={(e) => setPasskeyInput(e.target.value)}
								style={{
									flex: 1,
									padding: "calc(var(--space-base) / 2) var(--space-base)",
									borderWidth: "var(--rule-width)",
									borderStyle: "solid",
									borderColor: "var(--rule)",
									backgroundColor: "var(--ground)",
									color: "var(--ink)",
									fontFamily: "var(--font-mono)",
									fontSize: "var(--mono-size)",
									outline: "none",
								}}
							/>
							<button
								type="submit"
								style={{
									padding: "calc(var(--space-base) / 2) var(--gap-sm)",
									borderWidth: "var(--rule-width)",
									borderStyle: "solid",
									borderColor: "var(--rule)",
									backgroundColor: "var(--surface)",
									color: "var(--ink)",
									fontFamily: "var(--font-mono)",
									fontSize: "var(--mono-size)",
									cursor: "pointer",
								}}
							>
								Unlock
							</button>
						</div>
					</form>
				</div>
			</div>
		);
	}

	// -------------------------------------------------------------
	// AUTHORIZED SUPER ADMIN DASHBOARD VIEW
	// -------------------------------------------------------------
	const rosterContacts = roster.kind === "ready" ? roster.contacts : [];
	const searchNeedle = subSearch.trim().toLowerCase();
	const filteredContacts = rosterContacts.filter((c) =>
		c.email.toLowerCase().includes(searchNeedle),
	);
	const activeContactCount = rosterContacts.filter(
		(c) => !c.unsubscribed,
	).length;
	const rosterCountLabel =
		roster.kind === "ready" ? String(rosterContacts.length) : "—";
	const liveBroadcastCount = PUBLISHED_BROADCASTS.filter(
		(b) => b.active,
	).length;
	const previewingDraftCount = drafts.filter((d) => d.active).length;
	const formatCount = supportedFormats().length;

	return (
		<div
			style={{
				maxWidth: "var(--max-width)",
				margin: "0 auto",
				padding: "var(--gap-lg) var(--gap-md)",
				display: "flex",
				flexDirection: "column",
				gap: "var(--gap-md)",
			}}
		>
			{/* Top Bar / Verification Header */}
			<div
				style={{
					display: "flex",
					justifyContent: "space-between",
					alignItems: "flex-start",
					flexWrap: "wrap",
					gap: "var(--space-base)",
					borderBottomWidth: "var(--rule-width)",
					borderBottomStyle: "solid",
					borderBottomColor: "var(--rule)",
					paddingBottom: "var(--gap-sm)",
				}}
			>
				<div>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							gap: "calc(var(--space-base) / 2)",
						}}
					>
						<span
							style={{
								display: "inline-block",
								width: "var(--space-base)",
								height: "var(--space-base)",
								borderRadius: "var(--radius-pill)",
								backgroundColor: "var(--accent)",
							}}
						/>
						<span
							className="meta"
							style={{
								color: "var(--accent)",
								fontSize: "var(--mono-size)",
								letterSpacing: "0.1em",
								textTransform: "uppercase",
							}}
						>
							SUPER ADMIN COMMAND CENTER {"//"} VERIFIED
						</span>
					</div>
					<h1
						style={{
							fontSize: "var(--headline-size)",
							letterSpacing: "var(--headline-tracking)",
							fontWeight: 400,
							margin: "calc(var(--space-base) / 2) 0 0",
							color: "var(--ink)",
						}}
					>
						System Control & Telemetry
					</h1>
					<p
						className="mono"
						style={{
							fontSize: "var(--mono-size)",
							color: "var(--ink-muted)",
							margin: "calc(var(--space-base) / 4) 0 0",
						}}
					>
						Authenticated as: {userEmail}
					</p>
				</div>

				<div
					style={{
						display: "flex",
						gap: "var(--space-base)",
						alignItems: "center",
						flexWrap: "wrap",
					}}
				>
					<Link
						href="/"
						style={{
							padding: "calc(var(--space-base) / 2) var(--space-base)",
							borderRadius: "var(--radius-pill)",
							borderWidth: "var(--rule-width)",
							borderStyle: "solid",
							borderColor: "var(--rule)",
							color: "var(--ink)",
							fontFamily: "var(--font-mono)",
							fontSize: "var(--mono-size)",
							textDecoration: "none",
						}}
					>
						View Homepage ↗
					</Link>
					<button
						type="button"
						onClick={() => {
							refreshLocal();
							if (adminSecret.trim()) void loadRoster(adminSecret);
						}}
						style={{
							padding: "calc(var(--space-base) / 2) var(--space-base)",
							borderRadius: "var(--radius-pill)",
							borderWidth: "var(--rule-width)",
							borderStyle: "solid",
							borderColor: "var(--rule)",
							backgroundColor: "var(--surface)",
							color: "var(--ink)",
							fontFamily: "var(--font-mono)",
							fontSize: "var(--mono-size)",
							cursor: "pointer",
						}}
					>
						Refresh Data
					</button>
				</div>
			</div>

			{/* Admin API access: every server-backed tab uses this secret */}
			<form
				onSubmit={handleConnect}
				style={{
					...panelStyle,
					padding: "var(--space-base)",
					display: "flex",
					flexDirection: "column",
					gap: "calc(var(--space-base) / 2)",
				}}
			>
				<label
					htmlFor="admin-api-secret"
					className="meta"
					style={metaLabelStyle}
				>
					ADMIN_API_SECRET {"//"} SERVER ACCESS (THIS TAB ONLY, NEVER COMMITTED)
				</label>
				<div
					style={{
						display: "flex",
						gap: "var(--space-base)",
						flexWrap: "wrap",
					}}
				>
					<input
						id="admin-api-secret"
						type="password"
						placeholder="Paste ADMIN_API_SECRET from Vercel env"
						value={adminSecret}
						onChange={(e) => setAdminSecret(e.target.value)}
						style={{ ...fieldStyle, flex: 1, minWidth: "16rem" }}
					/>
					<button type="submit" style={primaryButtonStyle}>
						Connect ➔
					</button>
				</div>
				<span
					role="status"
					className="mono"
					style={{
						fontSize: "var(--mono-size)",
						color:
							roster.kind === "ready" ? "var(--accent)" : "var(--ink-muted)",
					}}
				>
					{describeRoster(roster)}
				</span>
			</form>

			{/* Module Navigation Tabs */}
			<div
				style={{
					display: "flex",
					gap: "calc(var(--space-base) / 2)",
					borderBottomWidth: "var(--rule-width)",
					borderBottomStyle: "solid",
					borderBottomColor: "var(--rule)",
					paddingBottom: "var(--space-base)",
					overflowX: "auto",
				}}
			>
				{(
					[
						{ id: "kpis", label: "KPIs & Telemetry" },
						{ id: "subscribers", label: `Subscribers (${rosterCountLabel})` },
						{
							id: "broadcasts",
							label: `Alerts & Banners (${liveBroadcastCount} live / ${drafts.length} drafts)`,
						},
						{ id: "extension", label: "Chrome Extension Radar" },
						{ id: "campaigns", label: "Email Dispatcher" },
						{
							id: "tickets",
							label: `Support Tickets (${tickets.length})`,
						},
						{ id: "audit", label: "Session Action Log" },
					] as const
				).map((tab) => {
					const isSelected = activeTab === tab.id;
					return (
						<button
							key={tab.id}
							type="button"
							onClick={() => setActiveTab(tab.id)}
							style={{
								padding: "calc(var(--space-base) / 2) var(--space-base)",
								borderRadius: "var(--radius-pill)",
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: isSelected ? "var(--rule-strong)" : "transparent",
								backgroundColor: isSelected ? "var(--ink)" : "transparent",
								color: isSelected ? "var(--ground)" : "var(--ink-muted)",
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
								cursor: "pointer",
								whiteSpace: "nowrap",
								textTransform: "uppercase",
								letterSpacing: "0.06em",
							}}
						>
							{tab.label}
						</button>
					);
				})}
			</div>

			{/* ============================================================= */}
			{/* TAB 1: KPIS & TELEMETRY */}
			{/* ============================================================= */}
			{activeTab === "kpis" && (
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						gap: "var(--gap-md)",
					}}
				>
					<div
						style={{
							display: "grid",
							gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
							gap: "var(--space-base)",
						}}
					>
						<div
							style={{
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--surface)",
								padding: "var(--gap-sm)",
							}}
						>
							<div
								className="meta"
								style={{
									color: "var(--ink-muted)",
									fontSize: "var(--mono-size)",
								}}
							>
								ACTIVE SUBSCRIBERS
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--display-size)",
									fontWeight: 400,
									color: "var(--accent)",
									lineHeight: 1.2,
								}}
							>
								{roster.kind === "ready"
									? activeContactCount.toLocaleString()
									: "—"}
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--mono-size)",
									color: "var(--ink-muted)",
								}}
							>
								{roster.kind === "ready"
									? `RESEND AUDIENCE // ${rosterContacts.length - activeContactCount} UNSUBSCRIBED`
									: "NOT LOADED — CONNECT ABOVE"}
							</div>
						</div>

						<div
							style={{
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--surface)",
								padding: "var(--gap-sm)",
							}}
						>
							<div
								className="meta"
								style={{
									color: "var(--ink-muted)",
									fontSize: "var(--mono-size)",
								}}
							>
								BROADCASTS
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--display-size)",
									fontWeight: 400,
									color: "var(--ink)",
									lineHeight: 1.2,
								}}
							>
								{liveBroadcastCount} LIVE
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--mono-size)",
									color: "var(--ink-muted)",
								}}
							>
								PUBLISHED IN SOURCE {"//"} {drafts.length} DRAFTS IN THIS
								BROWSER
							</div>
						</div>

						<div
							style={{
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--surface)",
								padding: "var(--gap-sm)",
							}}
						>
							<div
								className="meta"
								style={{
									color: "var(--ink-muted)",
									fontSize: "var(--mono-size)",
								}}
							>
								ENGINE MATRIX
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--display-size)",
									fontWeight: 400,
									color: "var(--ink)",
									lineHeight: 1.2,
								}}
							>
								{TOOLS.length} Tools
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--mono-size)",
									color: "var(--ink-muted)",
								}}
							>
								{formatCount} formats across {CATEGORIES.length} categories
							</div>
						</div>

						<div
							style={{
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--surface)",
								padding: "var(--gap-sm)",
							}}
						>
							<div
								className="meta"
								style={{
									color: "var(--ink-muted)",
									fontSize: "var(--mono-size)",
								}}
							>
								NETWORK LEAKAGE
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--display-size)",
									fontWeight: 400,
									color: "var(--accent)",
									lineHeight: 1.2,
								}}
							>
								0.00 KB
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--mono-size)",
									color: "var(--ink-muted)",
								}}
							>
								Verified by CI network guard
							</div>
						</div>
					</div>

					{/* Audience status (channels are not stored server-side) */}
					<div
						style={{
							...panelStyle,
							padding: "var(--gap-sm)",
							display: "flex",
							flexDirection: "column",
							gap: "var(--space-base)",
						}}
					>
						<span
							className="meta"
							style={{
								color: "var(--accent)",
								fontSize: "var(--mono-size)",
								letterSpacing: "0.08em",
								textTransform: "uppercase",
							}}
						>
							RESEND AUDIENCE STATUS
						</span>
						<div
							style={{
								display: "grid",
								gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
								gap: "var(--space-base)",
							}}
						>
							{(
								[
									["ACTIVE", activeContactCount],
									["UNSUBSCRIBED", rosterContacts.length - activeContactCount],
									["TOTAL CONTACTS", rosterContacts.length],
								] as const
							).map(([label, count]) => (
								<div
									key={label}
									style={{
										padding: "var(--space-base)",
										borderWidth: "var(--rule-width)",
										borderStyle: "solid",
										borderColor: "var(--rule)",
										backgroundColor: "var(--ground)",
									}}
								>
									<div
										className="meta"
										style={{
											color: "var(--ink-muted)",
											fontSize: "var(--mono-size)",
										}}
									>
										{label}
									</div>
									<div
										className="mono"
										style={{
											fontSize: "var(--headline-size)",
											color: "var(--ink)",
										}}
									>
										{roster.kind === "ready" ? count : "—"}
									</div>
								</div>
							))}
						</div>
						<span
							className="mono"
							style={{
								fontSize: "var(--mono-size)",
								color: "var(--ink-muted)",
							}}
						>
							Subscription channels are chosen in the signup form but are not
							stored on the server, so campaigns go to every active contact.
						</span>
					</div>
				</div>
			)}

			{/* ============================================================= */}
			{/* TAB 2: SUBSCRIBERS */}
			{/* ============================================================= */}
			{activeTab === "subscribers" && (
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						gap: "var(--gap-sm)",
					}}
				>
					<p
						className="mono"
						style={{
							fontSize: "var(--mono-size)",
							color: "var(--ink-muted)",
							margin: 0,
						}}
					>
						SOURCE: RESEND AUDIENCE (SERVER). Every change below is confirmed by
						the server before it is shown as done.
					</p>

					{/* Actions Strip */}
					<div
						style={{
							display: "flex",
							justifyContent: "space-between",
							alignItems: "center",
							gap: "var(--space-base)",
							flexWrap: "wrap",
						}}
					>
						<input
							type="text"
							placeholder="Search email..."
							aria-label="Search subscribers by email"
							value={subSearch}
							onChange={(e) => setSubSearch(e.target.value)}
							style={{ ...fieldStyle, backgroundColor: "var(--surface)" }}
						/>
						<div
							style={{
								display: "flex",
								gap: "var(--space-base)",
								flexWrap: "wrap",
							}}
						>
							<button
								type="button"
								onClick={() => void loadRoster(adminSecret)}
								disabled={roster.kind === "loading"}
								style={pillButtonStyle}
							>
								Reload
							</button>
							<button
								type="button"
								onClick={handleExportCSV}
								disabled={roster.kind !== "ready"}
								style={{
									...pillButtonStyle,
									opacity: roster.kind === "ready" ? 1 : 0.5,
								}}
							>
								Export CSV
							</button>
							<button
								type="button"
								onClick={handleExportJSON}
								disabled={roster.kind !== "ready"}
								style={{
									...pillButtonStyle,
									opacity: roster.kind === "ready" ? 1 : 0.5,
								}}
							>
								Export JSON
							</button>
						</div>
					</div>

					{/* Manual Add Subscriber Form */}
					<form
						onSubmit={handleAddSubscriber}
						style={{
							...panelStyle,
							display: "flex",
							gap: "var(--space-base)",
							padding: "var(--space-base)",
							flexWrap: "wrap",
						}}
					>
						<input
							type="email"
							placeholder="Add subscriber email (sends them the welcome email)..."
							aria-label="New subscriber email"
							value={newSubEmail}
							onChange={(e) => setNewSubEmail(e.target.value)}
							required
							style={{ ...fieldStyle, flex: 1, minWidth: "16rem" }}
						/>
						<button
							type="submit"
							disabled={pendingEmail !== null}
							style={primaryButtonStyle}
						>
							Add Subscriber ➔
						</button>
					</form>

					{rosterNotice && (
						<div role="status" style={noticeStyle(rosterNotice.type)}>
							{rosterNotice.text}
						</div>
					)}

					{/* Subscribers Table */}
					<div
						style={{
							...panelStyle,
							display: "flex",
							flexDirection: "column",
							overflowX: "auto",
						}}
					>
						<div
							style={{
								...monoText,
								display: "grid",
								gridTemplateColumns: "2fr 1.4fr 1fr 1.4fr",
								padding: "var(--space-base)",
								borderBottomWidth: "var(--rule-width)",
								borderBottomStyle: "solid",
								borderBottomColor: "var(--rule)",
								backgroundColor: "var(--ground)",
								color: "var(--ink-muted)",
								textTransform: "uppercase",
							}}
						>
							<span>Email</span>
							<span>Subscribed</span>
							<span>Status</span>
							<span>Actions</span>
						</div>

						{roster.kind !== "ready" ? (
							<div
								style={{
									...monoText,
									padding: "var(--gap-md)",
									textAlign: "center",
									color: "var(--ink-muted)",
								}}
							>
								{describeRoster(roster)}
							</div>
						) : filteredContacts.length === 0 ? (
							<div
								style={{
									...monoText,
									padding: "var(--gap-md)",
									textAlign: "center",
									color: "var(--ink-muted)",
								}}
							>
								{rosterContacts.length === 0
									? "THE AUDIENCE IS EMPTY — NO ONE HAS SUBSCRIBED YET."
									: "No subscribers match this search."}
							</div>
						) : (
							filteredContacts.map((c) => {
								const busy = pendingEmail === c.email;
								return (
									<div
										key={c.email}
										style={{
											...monoText,
											display: "grid",
											gridTemplateColumns: "2fr 1.4fr 1fr 1.4fr",
											padding: "var(--space-base)",
											borderBottomWidth: "var(--rule-width)",
											borderBottomStyle: "solid",
											borderBottomColor: "var(--rule)",
											alignItems: "center",
											opacity: busy ? 0.5 : 1,
										}}
									>
										<span style={{ color: "var(--ink)", fontWeight: 500 }}>
											{c.email}
										</span>
										<span style={{ color: "var(--ink-muted)" }}>
											{c.createdAt ? c.createdAt.slice(0, 10) : "—"}
										</span>
										<span
											style={{
												color: c.unsubscribed
													? "var(--ink-muted)"
													: "var(--accent)",
											}}
										>
											{c.unsubscribed ? "UNSUBSCRIBED" : "ACTIVE"}
										</span>
										<div
											style={{
												display: "flex",
												gap: "var(--space-base)",
												flexWrap: "wrap",
											}}
										>
											<button
												type="button"
												disabled={pendingEmail !== null}
												onClick={() =>
													void runSubscriberAction(
														c.unsubscribed ? "resubscribe" : "unsubscribe",
														c.email,
													)
												}
												style={textButtonStyle}
											>
												{c.unsubscribed ? "[resubscribe]" : "[unsubscribe]"}
											</button>
											<button
												type="button"
												disabled={pendingEmail !== null}
												onClick={() =>
													void runSubscriberAction("remove", c.email)
												}
												style={textButtonStyle}
											>
												[remove]
											</button>
										</div>
									</div>
								);
							})
						)}
					</div>
				</div>
			)}

			{/* ============================================================= */}
			{/* TAB 3: BROADCASTS & ALERTS */}
			{/* ============================================================= */}
			{activeTab === "broadcasts" && (
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						gap: "var(--gap-md)",
					}}
				>
					{/* Create Broadcast Form */}
					<form
						onSubmit={handleCreateBroadcast}
						style={{
							borderWidth: "var(--rule-width)",
							borderStyle: "solid",
							borderColor: "var(--rule)",
							backgroundColor: "var(--surface)",
							padding: "var(--gap-md)",
							display: "flex",
							flexDirection: "column",
							gap: "var(--space-base)",
						}}
					>
						<span
							className="meta"
							style={{
								color: "var(--accent)",
								fontSize: "var(--mono-size)",
								letterSpacing: "0.08em",
								textTransform: "uppercase",
							}}
						>
							COMPOSE BROADCAST DRAFT {"//"} PREVIEWS IN THIS BROWSER ONLY
						</span>

						<div
							style={{
								display: "grid",
								gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
								gap: "var(--space-base)",
							}}
						>
							<div>
								<label
									htmlFor="new-bc-type"
									className="meta"
									style={{
										color: "var(--ink-muted)",
										fontSize: "var(--mono-size)",
										display: "block",
										marginBottom: "calc(var(--space-base) / 4)",
									}}
								>
									Type
								</label>
								<select
									id="new-bc-type"
									value={newBcType}
									onChange={(e) =>
										setNewBcType(e.target.value as BroadcastType)
									}
									style={{
										width: "100%",
										padding: "calc(var(--space-base) / 2) var(--space-base)",
										borderWidth: "var(--rule-width)",
										borderStyle: "solid",
										borderColor: "var(--rule)",
										backgroundColor: "var(--ground)",
										color: "var(--ink)",
										fontFamily: "var(--font-mono)",
										fontSize: "var(--mono-size)",
									}}
								>
									<option value="banner">Banner (Top Bar)</option>
									<option value="popup">Modal Popup</option>
									<option value="toast">Notification Toast</option>
									<option value="reminder">Exit Reminder</option>
								</select>
							</div>

							<div>
								<label
									htmlFor="new-bc-level"
									className="meta"
									style={{
										color: "var(--ink-muted)",
										fontSize: "var(--mono-size)",
										display: "block",
										marginBottom: "calc(var(--space-base) / 4)",
									}}
								>
									Level
								</label>
								<select
									id="new-bc-level"
									value={newBcLevel}
									onChange={(e) =>
										setNewBcLevel(e.target.value as BroadcastLevel)
									}
									style={{
										width: "100%",
										padding: "calc(var(--space-base) / 2) var(--space-base)",
										borderWidth: "var(--rule-width)",
										borderStyle: "solid",
										borderColor: "var(--rule)",
										backgroundColor: "var(--ground)",
										color: "var(--ink)",
										fontFamily: "var(--font-mono)",
										fontSize: "var(--mono-size)",
									}}
								>
									<option value="accent">Accent (Mint)</option>
									<option value="info">Info</option>
									<option value="warning">Warning</option>
									<option value="critical">Critical</option>
								</select>
							</div>

							<div>
								<label
									htmlFor="new-bc-target"
									className="meta"
									style={{
										color: "var(--ink-muted)",
										fontSize: "var(--mono-size)",
										display: "block",
										marginBottom: "calc(var(--space-base) / 4)",
									}}
								>
									Target Route
								</label>
								<select
									id="new-bc-target"
									value={newBcTarget}
									onChange={(e) =>
										setNewBcTarget(e.target.value as BroadcastTarget)
									}
									style={{
										width: "100%",
										padding: "calc(var(--space-base) / 2) var(--space-base)",
										borderWidth: "var(--rule-width)",
										borderStyle: "solid",
										borderColor: "var(--rule)",
										backgroundColor: "var(--ground)",
										color: "var(--ink)",
										fontFamily: "var(--font-mono)",
										fontSize: "var(--mono-size)",
									}}
								>
									<option value="all">All Pages</option>
									<option value="home">Homepage Only</option>
									<option value="convert">Converter Tool Pages</option>
									<option value="tools">Tools Directory</option>
								</select>
							</div>
						</div>

						<input
							type="text"
							placeholder="Title (e.g. CHROME EXTENSION LAUNCH)"
							value={newBcTitle}
							onChange={(e) => setNewBcTitle(e.target.value)}
							required
							style={{
								padding: "calc(var(--space-base) / 2) var(--space-base)",
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--ground)",
								color: "var(--ink)",
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
								outline: "none",
							}}
						/>

						<textarea
							placeholder="Content message..."
							value={newBcContent}
							onChange={(e) => setNewBcContent(e.target.value)}
							required
							rows={2}
							style={{
								padding: "calc(var(--space-base) / 2) var(--space-base)",
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--ground)",
								color: "var(--ink)",
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
								outline: "none",
								resize: "vertical",
							}}
						/>

						<div
							style={{
								display: "grid",
								gridTemplateColumns: "1fr 2fr",
								gap: "var(--space-base)",
							}}
						>
							<input
								type="text"
								placeholder="CTA Label (e.g. LEARN MORE ➔)"
								value={newBcCtaLabel}
								onChange={(e) => setNewBcCtaLabel(e.target.value)}
								style={{
									padding: "calc(var(--space-base) / 2) var(--space-base)",
									borderWidth: "var(--rule-width)",
									borderStyle: "solid",
									borderColor: "var(--rule)",
									backgroundColor: "var(--ground)",
									color: "var(--ink)",
									fontFamily: "var(--font-mono)",
									fontSize: "var(--mono-size)",
									outline: "none",
								}}
							/>
							<input
								type="text"
								placeholder="CTA Target Href (e.g. #extension-spotlight)"
								value={newBcCtaHref}
								onChange={(e) => setNewBcCtaHref(e.target.value)}
								style={{
									padding: "calc(var(--space-base) / 2) var(--space-base)",
									borderWidth: "var(--rule-width)",
									borderStyle: "solid",
									borderColor: "var(--rule)",
									backgroundColor: "var(--ground)",
									color: "var(--ink)",
									fontFamily: "var(--font-mono)",
									fontSize: "var(--mono-size)",
									outline: "none",
								}}
							/>
						</div>

						<button
							type="submit"
							style={{
								alignSelf: "flex-start",
								padding: "var(--space-base) var(--gap-md)",
								borderRadius: "var(--radius-pill)",
								backgroundColor: "var(--ink)",
								color: "var(--ground)",
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
								fontWeight: 600,
								border: "none",
								cursor: "pointer",
								textTransform: "uppercase",
							}}
						>
							Save Draft ➔
						</button>
					</form>

					{/* Published broadcasts: committed source, what every visitor sees */}
					<div
						style={{
							...panelStyle,
							display: "flex",
							flexDirection: "column",
						}}
					>
						<div
							style={{
								...monoText,
								padding: "var(--space-base)",
								borderBottomWidth: "var(--rule-width)",
								borderBottomStyle: "solid",
								borderBottomColor: "var(--rule)",
								color: "var(--ink-muted)",
							}}
						>
							PUBLISHED {"//"} WHAT EVERY VISITOR SEES (PUBLISHED_BROADCASTS IN
							src/lib/broadcasts.ts, CHANGES ONLY THROUGH A DEPLOY)
						</div>
						{PUBLISHED_BROADCASTS.length === 0 ? (
							<div
								style={{
									...monoText,
									padding: "var(--gap-sm)",
									color: "var(--ink-muted)",
								}}
							>
								Nothing published.
							</div>
						) : (
							PUBLISHED_BROADCASTS.map((bc) => (
								<div
									key={bc.id}
									style={{
										padding: "var(--gap-sm)",
										borderBottomWidth: "var(--rule-width)",
										borderBottomStyle: "solid",
										borderBottomColor: "var(--rule)",
										display: "flex",
										flexDirection: "column",
										gap: "calc(var(--space-base) / 2)",
									}}
								>
									<span
										className="mono"
										style={{
											color:
												bc.level === "accent" ? "var(--accent)" : "var(--ink)",
											fontWeight: 600,
											fontSize: "var(--mono-size)",
										}}
									>
										[{bc.type.toUpperCase()}] {bc.title}{" "}
										<span
											style={{ color: "var(--ink-muted)", fontWeight: 400 }}
										>
											{"//"} {bc.active ? "LIVE" : "INACTIVE"} {"//"} TARGET:{" "}
											{bc.target.toUpperCase()}
										</span>
									</span>
									<p
										style={{
											fontSize: "var(--mono-size)",
											color: "var(--ink-muted)",
											margin: 0,
										}}
									>
										{bc.content}
									</p>
								</div>
							))
						)}
					</div>

					{/* Drafts: this browser only */}
					<div
						style={{
							...panelStyle,
							display: "flex",
							flexDirection: "column",
						}}
					>
						<div
							style={{
								...monoText,
								padding: "var(--space-base)",
								borderBottomWidth: "var(--rule-width)",
								borderBottomStyle: "solid",
								borderBottomColor: "var(--rule)",
								color: "var(--ink-muted)",
							}}
						>
							DRAFTS {"//"} THIS BROWSER ONLY ({previewingDraftCount} PREVIEWING
							HERE). NO VISITOR SEES A DRAFT UNTIL ITS SNIPPET IS DEPLOYED.
						</div>
						{snippetNotice && (
							<div
								role="status"
								style={{
									...noticeStyle("success"),
									margin: "var(--space-base)",
								}}
							>
								{snippetNotice}
							</div>
						)}
						{drafts.length === 0 ? (
							<div
								style={{
									...monoText,
									padding: "var(--gap-sm)",
									color: "var(--ink-muted)",
								}}
							>
								No drafts in this browser.
							</div>
						) : (
							drafts.map((bc) => (
								<div
									key={bc.id}
									style={{
										padding: "var(--gap-sm)",
										borderBottomWidth: "var(--rule-width)",
										borderBottomStyle: "solid",
										borderBottomColor: "var(--rule)",
										display: "flex",
										flexDirection: "column",
										gap: "var(--space-base)",
									}}
								>
									<div
										style={{
											display: "flex",
											justifyContent: "space-between",
											alignItems: "flex-start",
											gap: "var(--gap-sm)",
											flexWrap: "wrap",
										}}
									>
										<div
											style={{
												display: "flex",
												flexDirection: "column",
												gap: "calc(var(--space-base) / 2)",
												flex: 1,
											}}
										>
											<span
												className="mono"
												style={{
													color: "var(--ink)",
													fontWeight: 600,
													fontSize: "var(--mono-size)",
												}}
											>
												DRAFT — THIS BROWSER ONLY {"//"} [
												{bc.type.toUpperCase()}] {bc.title}
											</span>
											<span
												className="mono"
												style={{
													fontSize: "var(--mono-size)",
													color: "var(--ink-muted)",
												}}
											>
												TARGET: {bc.target.toUpperCase()}
											</span>
											<p
												style={{
													fontSize: "var(--mono-size)",
													color: "var(--ink-muted)",
													margin: 0,
												}}
											>
												{bc.content}
											</p>
										</div>
										<div
											style={{
												display: "flex",
												gap: "var(--space-base)",
												alignItems: "center",
												flexWrap: "wrap",
											}}
										>
											<button
												type="button"
												onClick={() => handleToggleDraft(bc.id)}
												aria-pressed={bc.active}
												style={{
													...pillButtonStyle,
													borderColor: bc.active
														? "var(--accent)"
														: "var(--rule)",
													color: bc.active
														? "var(--accent)"
														: "var(--ink-muted)",
												}}
											>
												{bc.active ? "PREVIEWING HERE" : "PREVIEW OFF"}
											</button>
											<button
												type="button"
												onClick={() => void handleCopySnippet(bc)}
												style={pillButtonStyle}
											>
												Copy Publish Snippet
											</button>
											<button
												type="button"
												onClick={() => handleDeleteDraft(bc.id)}
												style={textButtonStyle}
											>
												[delete]
											</button>
										</div>
									</div>
									{openSnippetId === bc.id && (
										<pre
											style={{
												...monoText,
												margin: 0,
												padding: "var(--space-base)",
												backgroundColor: "var(--ground)",
												borderWidth: "var(--rule-width)",
												borderStyle: "solid",
												borderColor: "var(--rule)",
												color: "var(--ink)",
												whiteSpace: "pre-wrap",
												wordBreak: "break-word",
												userSelect: "all",
											}}
										>
											{buildPublishSnippet(bc)}
										</pre>
									)}
								</div>
							))
						)}
					</div>
				</div>
			)}

			{/* ============================================================= */}
			{/* TAB 4: CHROME EXTENSION RADAR */}
			{/* ============================================================= */}
			{activeTab === "extension" && (
				<div
					style={{
						borderWidth: "var(--rule-width)",
						borderStyle: "solid",
						borderColor: "var(--rule)",
						backgroundColor: "var(--surface)",
						padding: "var(--gap-md)",
						display: "flex",
						flexDirection: "column",
						gap: "var(--space-base)",
					}}
				>
					<span
						className="meta"
						style={{
							color: "var(--accent)",
							fontSize: "var(--mono-size)",
							letterSpacing: "0.08em",
							textTransform: "uppercase",
						}}
					>
						CHROME WEB STORE {"//"} RELEASE STATUS
					</span>
					<h3
						style={{
							fontSize: "var(--headline-size)",
							letterSpacing: "var(--headline-tracking)",
							fontWeight: 400,
							margin: 0,
							color: "var(--ink)",
						}}
					>
						Extension Readiness Dashboard
					</h3>
					<div
						style={{
							display: "grid",
							gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
							gap: "var(--space-base)",
							marginTop: "var(--space-base)",
						}}
					>
						<div
							style={{
								padding: "var(--space-base)",
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--ground)",
							}}
						>
							<div
								className="meta"
								style={{
									color: "var(--ink-muted)",
									fontSize: "var(--mono-size)",
								}}
							>
								VERSION
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--headline-size)",
									color: "var(--ink)",
								}}
							>
								0.2.1
							</div>
						</div>
						<div
							style={{
								padding: "var(--space-base)",
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--ground)",
							}}
						>
							<div
								className="meta"
								style={{
									color: "var(--ink-muted)",
									fontSize: "var(--mono-size)",
								}}
							>
								REVIEW STATUS
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--headline-size)",
									color: "var(--accent)",
								}}
							>
								In Review
							</div>
						</div>
						<div
							style={{
								padding: "var(--space-base)",
								borderWidth: "var(--rule-width)",
								borderStyle: "solid",
								borderColor: "var(--rule)",
								backgroundColor: "var(--ground)",
							}}
						>
							<div
								className="meta"
								style={{
									color: "var(--ink-muted)",
									fontSize: "var(--mono-size)",
								}}
							>
								MANIFEST
							</div>
							<div
								className="mono"
								style={{
									fontSize: "var(--headline-size)",
									color: "var(--ink)",
								}}
							>
								V3 Compliant
							</div>
						</div>
					</div>

					<p
						style={{
							fontSize: "var(--mono-size)",
							color: "var(--ink-muted)",
							lineHeight: 1.6,
							marginTop: "var(--space-base)",
						}}
					>
						Package bundle `convrtr-extension-v0.2.1.zip` built with full Side
						Panel, Quick Popup, Omnibox, and Content Script DOM media extraction
						modules. Extension is live — use the broadcast campaign to notify
						all subscribed users about updates and events.
					</p>
				</div>
			)}

			{/* ============================================================= */}
			{/* TAB 5: EMAIL DISPATCHER */}
			{/* ============================================================= */}
			{activeTab === "campaigns" && (
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						gap: "var(--gap-md)",
					}}
				>
					<form
						onSubmit={handleSendCampaign}
						style={{
							...panelStyle,
							padding: "var(--gap-md)",
							display: "flex",
							flexDirection: "column",
							gap: "var(--space-base)",
						}}
					>
						<span
							className="meta"
							style={{
								color: "var(--accent)",
								fontSize: "var(--mono-size)",
								letterSpacing: "0.08em",
								textTransform: "uppercase",
							}}
						>
							COMPOSE DISPATCH CAMPAIGN {"//"} RESEND BROADCAST
						</span>
						<p
							className="mono"
							style={{
								fontSize: "var(--mono-size)",
								color: "var(--ink-muted)",
								margin: 0,
							}}
						>
							The server picks the recipients: every active contact in the
							Resend audience. Each email carries a one-click unsubscribe link.
							Step one is a dry run that only counts recipients; nothing sends
							until you confirm.
						</p>

						<input
							type="text"
							placeholder="Subject line (e.g. convrtr for Chrome is Live on Web Store)"
							aria-label="Campaign subject"
							value={campaignSubject}
							onChange={(e) => setCampaignSubject(e.target.value)}
							required
							style={fieldStyle}
						/>

						<textarea
							placeholder="Write announcement body in markdown..."
							aria-label="Campaign body"
							value={campaignBody}
							onChange={(e) => setCampaignBody(e.target.value)}
							required
							rows={6}
							style={{
								...fieldStyle,
								padding: "var(--space-base)",
								resize: "vertical",
							}}
						/>

						{campaignStatus && (
							<div role="status" style={noticeStyle(campaignStatus.type)}>
								{campaignStatus.text}
							</div>
						)}

						<div
							style={{
								display: "flex",
								gap: "var(--space-base)",
								flexWrap: "wrap",
								alignItems: "center",
							}}
						>
							<button
								type="submit"
								disabled={campaignBusy !== "idle"}
								style={{
									...primaryButtonStyle,
									padding: "var(--space-base) var(--gap-md)",
									cursor: campaignBusy !== "idle" ? "wait" : "pointer",
									opacity: campaignBusy !== "idle" ? 0.6 : 1,
								}}
							>
								{campaignBusy === "checking"
									? "Counting recipients…"
									: campaignBusy === "sending"
										? "Dispatching via Resend…"
										: campaignIsPrepared && campaignPrepared
											? `Confirm: Send to ${campaignPrepared.recipients} recipients ➔`
											: "Dry Run: Count Recipients ➔"}
							</button>
							{campaignIsPrepared && campaignBusy === "idle" && (
								<button
									type="button"
									onClick={() => {
										setCampaignPrepared(null);
										setCampaignStatus(null);
									}}
									style={textButtonStyle}
								>
									[cancel]
								</button>
							)}
						</div>
					</form>

					{/* Campaign History Log */}
					<div
						style={{
							...panelStyle,
							display: "flex",
							flexDirection: "column",
						}}
					>
						<div
							style={{
								...monoText,
								padding: "var(--space-base)",
								borderBottomWidth: "var(--rule-width)",
								borderBottomStyle: "solid",
								borderBottomColor: "var(--rule)",
								color: "var(--ink-muted)",
							}}
						>
							CAMPAIGNS DISPATCHED IN THIS TAB (NOT PERSISTED)
						</div>
						{campaignLogs.length === 0 ? (
							<div
								style={{
									...monoText,
									padding: "var(--gap-sm)",
									color: "var(--ink-muted)",
								}}
							>
								No campaigns dispatched in this session.
							</div>
						) : (
							campaignLogs.map((log) => (
								<div
									key={log.date}
									style={{
										...monoText,
										padding: "var(--space-base)",
										borderBottomWidth: "var(--rule-width)",
										borderBottomStyle: "solid",
										borderBottomColor: "var(--rule)",
										display: "flex",
										justifyContent: "space-between",
										gap: "var(--space-base)",
										flexWrap: "wrap",
									}}
								>
									<span style={{ color: "var(--ink)" }}>{log.subject}</span>
									<span style={{ color: "var(--ink-muted)" }}>
										{log.outcome} {"//"} {log.recipients} sent {"//"} {log.date}
									</span>
								</div>
							))
						)}
					</div>
				</div>
			)}

			{/* ============================================================= */}
			{/* TAB 6: SUPPORT TICKETS */}
			{/* ============================================================= */}
			{activeTab === "tickets" && (
				<div
					style={{
						borderWidth: "var(--rule-width)",
						borderStyle: "solid",
						borderColor: "var(--rule)",
						backgroundColor: "var(--surface)",
						display: "flex",
						flexDirection: "column",
					}}
				>
					<div
						style={{
							padding: "var(--space-base)",
							borderBottomWidth: "var(--rule-width)",
							borderBottomStyle: "solid",
							borderBottomColor: "var(--rule)",
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: "var(--space-base)",
							flexWrap: "wrap",
						}}
					>
						<span
							style={{
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
								color: "var(--ink-muted)",
							}}
						>
							TICKETS FILED FROM THIS BROWSER (AUTO{" "}
							{tickets.filter((t) => t.origin === "auto").length} {"//"} USER{" "}
							{tickets.filter((t) => t.origin === "user").length})
						</span>
						<div
							style={{
								display: "flex",
								gap: "calc(var(--space-base) / 2)",
							}}
						>
							<button
								type="button"
								onClick={() => setTickets(getTickets())}
								style={{
									fontFamily: "var(--font-mono)",
									fontSize: "var(--mono-size)",
									background: "transparent",
									border: "var(--rule-width) solid var(--rule)",
									color: "var(--ink)",
									cursor: "pointer",
									padding: "calc(var(--space-base) / 2) var(--space-base)",
								}}
							>
								REFRESH
							</button>
							<button
								type="button"
								onClick={() => {
									clearTickets();
									setTickets([]);
									setExpandedTicketId(null);
									logAction("Cleared this browser's ticket list");
								}}
								style={{
									fontFamily: "var(--font-mono)",
									fontSize: "var(--mono-size)",
									background: "transparent",
									border: "var(--rule-width) solid var(--rule)",
									color: "var(--ink-muted)",
									cursor: "pointer",
									padding: "calc(var(--space-base) / 2) var(--space-base)",
								}}
							>
								CLEAR ALL
							</button>
						</div>
					</div>
					<div
						style={{
							...monoText,
							padding: "var(--space-base)",
							borderBottomWidth: "var(--rule-width)",
							borderBottomStyle: "solid",
							borderBottomColor: "var(--rule)",
							color: "var(--ink-muted)",
							display: "flex",
							flexDirection: "column",
							gap: "calc(var(--space-base) / 2)",
						}}
					>
						<span>
							This list only holds tickets raised in THIS browser. Tickets from
							every visitor are delivered by email to the maintainer inbox — the
							inbox is the complete record, not this list.
						</span>
						<span>
							EMAIL STATUS: SENT = DELIVERED TO THE INBOX {"//"} QUEUED =
							DELIVERY FAILED, SAVED AND RETRIED AUTOMATICALLY {"//"} THROTTLED
							= LEGACY, SKIPPED BY AN OLDER BUILD'S HOURLY LIMIT (EVERY FAILURE
							IS NOW SENT) {"//"} FAILED = NOT DELIVERED {"//"} LOCAL-ONLY =
							NEVER SENT.
						</span>
					</div>
					{tickets.length === 0 && (
						<div
							style={{
								...monoText,
								padding: "var(--gap-md)",
								color: "var(--ink-muted)",
							}}
						>
							NO TICKETS IN THIS BROWSER.
						</div>
					)}
					{tickets.map((ticket) => {
						const expanded = expandedTicketId === ticket.id;
						return (
							<div
								key={ticket.id}
								style={{
									borderBottomWidth: "var(--rule-width)",
									borderBottomStyle: "solid",
									borderBottomColor: "var(--rule)",
								}}
							>
								<button
									type="button"
									onClick={() =>
										setExpandedTicketId(expanded ? null : ticket.id)
									}
									aria-expanded={expanded}
									style={{
										width: "100%",
										display: "flex",
										justifyContent: "space-between",
										gap: "var(--space-base)",
										padding: "calc(var(--space-base) / 2) var(--space-base)",
										background: "transparent",
										border: "none",
										cursor: "pointer",
										textAlign: "left",
										fontFamily: "var(--font-mono)",
										fontSize: "var(--mono-size)",
									}}
								>
									<span style={{ color: "var(--ink)" }}>
										<span
											style={{
												color:
													ticket.origin === "auto"
														? "var(--accent)"
														: "var(--ink)",
											}}
										>
											[{ticket.origin.toUpperCase()}]
										</span>{" "}
										{ticket.summary}
									</span>
									<span
										style={{
											color: "var(--ink-muted)",
											whiteSpace: "nowrap",
										}}
									>
										EMAIL {ticket.email.toUpperCase()} {"//"}{" "}
										{new Date(ticket.createdAt).toISOString()}
									</span>
								</button>
								{expanded && (
									<div
										style={{
											padding: "var(--space-base)",
											borderTopWidth: "var(--rule-width)",
											borderTopStyle: "solid",
											borderTopColor: "var(--rule)",
											backgroundColor: "var(--ground)",
											display: "flex",
											flexDirection: "column",
											gap: "var(--space-base)",
										}}
									>
										{ticket.userMessage && (
											<p
												style={{
													margin: 0,
													fontSize: "var(--body-size)",
													color: "var(--ink)",
												}}
											>
												{ticket.userMessage}
											</p>
										)}
										<pre
											style={{
												margin: 0,
												whiteSpace: "pre-wrap",
												wordBreak: "break-word",
												fontFamily: "var(--font-mono)",
												fontSize: "var(--mono-size)",
												color: "var(--ink-muted)",
											}}
										>
											{buildAutoTicketMarkdown(ticket)}
										</pre>
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}

			{activeTab === "audit" && (
				<div
					style={{
						borderWidth: "var(--rule-width)",
						borderStyle: "solid",
						borderColor: "var(--rule)",
						backgroundColor: "var(--surface)",
						display: "flex",
						flexDirection: "column",
					}}
				>
					<div
						style={{
							padding: "var(--space-base)",
							borderBottomWidth: "var(--rule-width)",
							borderBottomStyle: "solid",
							borderBottomColor: "var(--rule)",
							fontFamily: "var(--font-mono)",
							fontSize: "var(--mono-size)",
							color: "var(--ink-muted)",
						}}
					>
						SESSION ACTION LOG {"//"} THIS TAB ONLY, NOT PERSISTED (LAST 50
						EVENTS)
					</div>
					{auditLogs.map((log) => (
						<div
							key={`${log.timestamp}-${log.action}`}
							style={{
								padding: "calc(var(--space-base) / 2) var(--space-base)",
								borderBottomWidth: "var(--rule-width)",
								borderBottomStyle: "solid",
								borderBottomColor: "var(--rule)",
								display: "flex",
								justifyContent: "space-between",
								fontFamily: "var(--font-mono)",
								fontSize: "var(--mono-size)",
							}}
						>
							<span style={{ color: "var(--ink)" }}>{log.action}</span>
							<span style={{ color: "var(--ink-muted)" }}>
								{log.actor} {"//"} {log.timestamp}
							</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
