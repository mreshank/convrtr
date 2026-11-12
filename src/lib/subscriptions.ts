import { apiUrl } from "@/lib/api-base";

/**
 * Subscription System & Audience Management.
 *
 * The real subscriber list lives server-side in the Resend Audience
 * (`/api/subscribe`, `/api/subscribers`). This browser store only remembers
 * which addresses this visitor subscribed from this device, and is written
 * after the server confirms. Channels:
 * - Release radar: extension updates, events, and announcements
 * - Ecosystem & product updates
 * - Engine format decoders and release notes
 * - Security & privacy compliance dispatches
 */

export type SubscriptionChannel =
	| "extension"
	| "ecosystem"
	| "releases"
	| "security";

export interface Subscriber {
	id: string;
	email: string;
	channels: SubscriptionChannel[];
	subscribedAt: number;
	status: "active" | "unsubscribed";
	source: "hero" | "extension-waitlist" | "footer" | "radar" | "admin";
	userAgent?: string;
}

const STORAGE_KEY = "convrtr_subscribers";

/**
 * Ids of the placeholder subscribers earlier builds wrote into localStorage
 * on first read (dev@acme-systems.io and three more strangers' addresses).
 * The admin campaign composer builds its recipient list from this store, so
 * once `/api/campaign` could actually run, those placeholders would have been
 * sent real email. They are never written now, and any copies already sitting
 * in a browser are dropped the next time the list is read.
 */
const LEGACY_SEED_ID_PREFIX = "sub-seed-";

export function getSubscribers(): Subscriber[] {
	if (typeof window === "undefined") return [];
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		const real = (parsed as Subscriber[]).filter(
			(s) => !String(s?.id ?? "").startsWith(LEGACY_SEED_ID_PREFIX),
		);
		if (real.length !== parsed.length) {
			localStorage.setItem(STORAGE_KEY, JSON.stringify(real));
		}
		return real;
	} catch {
		// Storage access restricted
	}
	return [];
}

export function saveSubscribers(subscribers: Subscriber[]): void {
	if (typeof window === "undefined") return;
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(subscribers));
	} catch {
		// Storage error
	}
}

export const INVALID_EMAIL_MESSAGE = "Please enter a valid email address.";

export function isValidSubscriberEmail(email: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim().toLowerCase());
}

export function subscribeUser(
	email: string,
	channels: SubscriptionChannel[] = ["extension", "ecosystem"],
	source: Subscriber["source"] = "extension-waitlist",
): { success: boolean; message: string; subscriber?: Subscriber } {
	const trimmed = email.trim().toLowerCase();
	if (!isValidSubscriberEmail(trimmed)) {
		return { success: false, message: INVALID_EMAIL_MESSAGE };
	}

	const list = getSubscribers();
	const existingIndex = list.findIndex(
		(s) => s.email.toLowerCase() === trimmed,
	);

	const existing = existingIndex >= 0 ? list[existingIndex] : undefined;
	if (existing) {
		const mergedChannels = Array.from(
			new Set([...existing.channels, ...channels]),
		);
		const updated: Subscriber = {
			...existing,
			channels: mergedChannels,
			status: "active",
		};
		list[existingIndex] = updated;
		saveSubscribers(list);
		return {
			success: true,
			message: "Subscription preferences updated successfully.",
			subscriber: updated,
		};
	}

	const newSub: Subscriber = {
		id: `sub-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}`,
		email: trimmed,
		channels: channels.length > 0 ? channels : ["extension", "ecosystem"],
		subscribedAt: Date.now(),
		status: "active",
		source,
		userAgent:
			typeof navigator !== "undefined" ? navigator.userAgent : undefined,
	};

	list.unshift(newSub);
	saveSubscribers(list);
	return {
		success: true,
		message:
			"You are subscribed for release updates, events, and ecosystem news.",
		subscriber: newSub,
	};
}

export function deleteSubscriber(id: string): void {
	const list = getSubscribers().filter((s) => s.id !== id);
	saveSubscribers(list);
}

/**
 * Registers the subscription server-side (welcome email + Audience sync).
 * The server is the record of truth: callers show success only when this
 * returns true, which requires the handler's explicit `{ ok: true }` (a
 * bare 2xx could be a static host's HTML fallback). Never throws.
 */
export async function syncSubscriptionRemote(
	email: string,
	channels: SubscriptionChannel[] = ["extension", "ecosystem"],
	source: Subscriber["source"] = "extension-waitlist",
): Promise<boolean> {
	try {
		if (typeof fetch === "undefined") return false;
		if (typeof navigator !== "undefined" && !navigator.onLine) return false;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 8000);
		try {
			const res = await fetch(apiUrl("/api/subscribe"), {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify({ email, channels, source }),
				signal: controller.signal,
			});
			if (!res.ok) return false;
			const body = (await res.json().catch(() => null)) as {
				ok?: unknown;
			} | null;
			return body?.ok === true;
		} finally {
			clearTimeout(timer);
		}
	} catch {
		return false;
	}
}

export function toggleSubscriberStatus(id: string): void {
	const list = getSubscribers();
	const sub = list.find((s) => s.id === id);
	if (sub) {
		sub.status = sub.status === "active" ? "unsubscribed" : "active";
		saveSubscribers(list);
	}
}

export function getSubscriptionStats(): {
	totalCount: number;
	extensionCount: number;
	ecosystemCount: number;
	releasesCount: number;
	activeRatio: number;
} {
	const list = getSubscribers();
	const activeList = list.filter((s) => s.status === "active");
	const extensionCount = activeList.filter((s) =>
		s.channels.includes("extension"),
	).length;
	const ecosystemCount = activeList.filter((s) =>
		s.channels.includes("ecosystem"),
	).length;
	const releasesCount = activeList.filter((s) =>
		s.channels.includes("releases"),
	).length;

	return {
		totalCount: list.length,
		extensionCount,
		ecosystemCount,
		releasesCount,
		activeRatio: list.length > 0 ? activeList.length / list.length : 1,
	};
}

export function exportSubscribersCSV(): string {
	const list = getSubscribers();
	const header = "ID,Email,Channels,Status,SubscribedAt,Source\n";
	const rows = list
		.map(
			(s) =>
				`"${s.id}","${s.email}","${s.channels.join(";")}",` +
				`"${s.status}","${new Date(s.subscribedAt).toISOString()}","${s.source}"`,
		)
		.join("\n");
	return header + rows;
}

export function exportSubscribersJSON(): string {
	return JSON.stringify(getSubscribers(), null, 2);
}
