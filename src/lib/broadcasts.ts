/**
 * Broadcasts: site-wide banners, popups, toasts and reminders.
 *
 * There is no shared backend store for broadcasts. Earlier builds kept the
 * whole list in each visitor's own localStorage, seeded with two messages
 * carrying made-up impression and click counts, so a broadcast the admin
 * "pushed live" from the dashboard existed only in the admin's browser while
 * the dashboard implied every visitor saw it.
 *
 * The model is now explicit:
 * - `PUBLISHED_BROADCASTS` is committed source. It is the only list real
 *   visitors ever see, and it changes only through a deploy.
 * - The admin dashboard composes DRAFTS. A draft lives in the admin's own
 *   browser, previews there (flagged as a draft), and is published by
 *   copying its snippet into `PUBLISHED_BROADCASTS` and deploying.
 *
 * No impression or click counters exist: the product makes no remote
 * telemetry calls, so any number shown would be either per-browser noise or
 * invented.
 */

export type BroadcastType = "banner" | "popup" | "toast" | "reminder";
export type BroadcastLevel = "info" | "accent" | "warning" | "critical";
export type BroadcastTarget = "all" | "home" | "convert" | "tools";

export interface BroadcastMessage {
	id: string;
	type: BroadcastType;
	title: string;
	content: string;
	level: BroadcastLevel;
	target: BroadcastTarget;
	active: boolean;
	cta?: {
		label: string;
		href: string;
	};
	createdAt: number;
	expiresAt?: number;
	dismissible: boolean;
	/** Set only on browser-local drafts; never on published entries. */
	draft?: true;
}

/**
 * The broadcasts every visitor sees. Publish a dashboard draft by pasting its
 * "COPY PUBLISH SNIPPET" output into this array and deploying.
 */
export const PUBLISHED_BROADCASTS: readonly BroadcastMessage[] = [
	{
		id: "broadcast-ext-live-02",
		type: "banner",
		title: "CHROME EXTENSION // NOW LIVE",
		content:
			"convrtr for Chrome is live — 1-click install, same local engines.",
		level: "accent",
		target: "all",
		active: true,
		cta: {
			label: "GET RELEASE UPDATES ↗",
			href: "#extension-waitlist",
		},
		createdAt: Date.UTC(2026, 8, 26),
		dismissible: true,
	},
];

const DRAFTS_KEY = "convrtr_broadcast_drafts_v1";
const DISMISSED_KEY = "convrtr_dismissed_broadcasts";
/**
 * Pre-split storage key. It held the seeded list (with fake metrics) for
 * every visitor, plus anything the admin created in their own browser.
 */
const LEGACY_STORE_KEY = "convrtr_broadcast_messages";
/** Ids that only ever came from the old seed, never from an admin. */
const LEGACY_SEED_IDS = new Set([
	"broadcast-ext-launch-01",
	"broadcast-ext-live-01",
	"broadcast-ext-live-02",
	"broadcast-engine-release-02",
]);

function storage(): Storage | null {
	if (typeof window === "undefined") return null;
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

function isBroadcast(value: unknown): value is BroadcastMessage {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.id === "string" &&
		typeof v.title === "string" &&
		typeof v.content === "string"
	);
}

/** Strips fields that must never travel with a broadcast (old fake metrics). */
function normalizeDraft(input: BroadcastMessage): BroadcastMessage {
	const {
		impressions: _impressions,
		clicks: _clicks,
		...rest
	} = input as BroadcastMessage & { impressions?: unknown; clicks?: unknown };
	return { ...rest, draft: true };
}

/**
 * One-time move off the legacy key: seeded copies are dropped (so stale
 * storage can never override the published list or resurrect fake numbers),
 * and anything an admin actually created there becomes a draft.
 */
function migrateLegacyStore(store: Storage): BroadcastMessage[] {
	let raw: string | null = null;
	try {
		raw = store.getItem(LEGACY_STORE_KEY);
	} catch {
		return [];
	}
	if (raw === null) return [];
	let carried: BroadcastMessage[] = [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			carried = parsed
				.filter(isBroadcast)
				.filter((m) => !LEGACY_SEED_IDS.has(m.id))
				.map(normalizeDraft);
		}
	} catch {
		// Corrupt legacy entry: nothing worth carrying.
	}
	try {
		store.removeItem(LEGACY_STORE_KEY);
	} catch {
		// Storage locked; migration retries next read.
	}
	return carried;
}

/** Drafts composed in this browser. Never visible to any other visitor. */
export function getDraftBroadcasts(): BroadcastMessage[] {
	const store = storage();
	if (!store) return [];
	const migrated = migrateLegacyStore(store);
	let drafts: BroadcastMessage[] = [];
	try {
		const raw = store.getItem(DRAFTS_KEY);
		const parsed: unknown = raw ? JSON.parse(raw) : [];
		if (Array.isArray(parsed)) {
			drafts = parsed.filter(isBroadcast).map(normalizeDraft);
		}
	} catch {
		drafts = [];
	}
	if (migrated.length > 0) {
		const known = new Set(drafts.map((d) => d.id));
		drafts = [...migrated.filter((m) => !known.has(m.id)), ...drafts];
		saveDraftBroadcasts(drafts);
	}
	return drafts;
}

export function saveDraftBroadcasts(drafts: BroadcastMessage[]): void {
	const store = storage();
	if (!store) return;
	try {
		store.setItem(DRAFTS_KEY, JSON.stringify(drafts.map(normalizeDraft)));
	} catch {
		// Storage error
	}
}

export function createDraftBroadcast(
	input: Omit<BroadcastMessage, "id" | "createdAt" | "draft">,
): BroadcastMessage {
	const draft: BroadcastMessage = {
		...input,
		id: `bc-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
		createdAt: Date.now(),
		draft: true,
	};
	saveDraftBroadcasts([draft, ...getDraftBroadcasts()]);
	return draft;
}

/** Toggles whether a draft previews in this browser. */
export function toggleDraftPreview(id: string): void {
	saveDraftBroadcasts(
		getDraftBroadcasts().map((d) =>
			d.id === id ? { ...d, active: !d.active } : d,
		),
	);
}

export function deleteDraftBroadcast(id: string): void {
	saveDraftBroadcasts(getDraftBroadcasts().filter((d) => d.id !== id));
}

/**
 * The object literal to paste into `PUBLISHED_BROADCASTS`. JSON is a valid
 * TypeScript object literal, so the snippet pastes without edits.
 */
export function buildPublishSnippet(draft: BroadcastMessage): string {
	const { draft: _draft, ...published } = normalizeDraft(draft);
	return `${JSON.stringify({ ...published, active: true }, null, "\t")},`;
}

export function getDismissedBroadcastIds(): string[] {
	const store = storage();
	if (!store) return [];
	try {
		const raw = store.getItem(DISMISSED_KEY);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((id): id is string => typeof id === "string")
			: [];
	} catch {
		return [];
	}
}

export function dismissBroadcast(id: string): void {
	const store = storage();
	if (!store) return;
	try {
		const dismissed = getDismissedBroadcastIds();
		if (!dismissed.includes(id)) {
			dismissed.push(id);
			store.setItem(DISMISSED_KEY, JSON.stringify(dismissed));
		}
	} catch {
		// Storage error
	}
}

function matchesPath(target: BroadcastTarget, pathname: string): boolean {
	if (target === "all") return true;
	if (target === "home") return pathname === "/" || pathname === "";
	if (target === "convert") return pathname.startsWith("/convert");
	if (target === "tools") return pathname.startsWith("/tools");
	return false;
}

/**
 * What the banner shows on `pathname`. Drafts previewing in this browser come
 * first so an admin can see their draft in place; for every other visitor the
 * draft list is empty and only published entries apply.
 */
export function getActiveBroadcastsForPath(
	pathname: string,
	now: number = Date.now(),
): BroadcastMessage[] {
	const dismissed = new Set(getDismissedBroadcastIds());
	return [...getDraftBroadcasts(), ...PUBLISHED_BROADCASTS].filter(
		(m) =>
			m.active &&
			!dismissed.has(m.id) &&
			(m.expiresAt === undefined || m.expiresAt > now) &&
			matchesPath(m.target, pathname),
	);
}
