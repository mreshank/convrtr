import { beforeEach, describe, expect, it } from "vitest";
import {
	buildPublishSnippet,
	createDraftBroadcast,
	deleteDraftBroadcast,
	dismissBroadcast,
	getActiveBroadcastsForPath,
	getDraftBroadcasts,
	PUBLISHED_BROADCASTS,
	toggleDraftPreview,
} from "../broadcasts";

const LEGACY_KEY = "convrtr_broadcast_messages";

function draftInput(title: string, target: "all" | "home" | "convert" = "all") {
	return {
		type: "banner" as const,
		title,
		content: `${title} content`,
		level: "accent" as const,
		target,
		active: true,
		dismissible: true,
	};
}

describe("broadcasts", () => {
	beforeEach(() => {
		localStorage.clear();
	});

	it("publishes only committed broadcasts, with no invented metrics", () => {
		expect(PUBLISHED_BROADCASTS.length).toBeGreaterThan(0);
		for (const bc of PUBLISHED_BROADCASTS) {
			expect(bc.draft).toBeUndefined();
			expect(bc).not.toHaveProperty("impressions");
			expect(bc).not.toHaveProperty("clicks");
		}
		const ids = getActiveBroadcastsForPath("/").map((b) => b.id);
		expect(ids).toEqual(
			PUBLISHED_BROADCASTS.filter((b) => b.active && b.target === "all").map(
				(b) => b.id,
			),
		);
	});

	it("keeps drafts in this browser only and marks them as drafts", () => {
		const draft = createDraftBroadcast(draftInput("TEST BANNER"));
		expect(draft.draft).toBe(true);
		expect(getDraftBroadcasts().map((d) => d.id)).toEqual([draft.id]);
		expect(PUBLISHED_BROADCASTS.some((b) => b.id === draft.id)).toBe(false);

		// Previewing drafts come first so the admin sees theirs in place.
		expect(getActiveBroadcastsForPath("/")[0]?.id).toBe(draft.id);

		toggleDraftPreview(draft.id);
		expect(getActiveBroadcastsForPath("/").some((b) => b.id === draft.id)).toBe(
			false,
		);

		deleteDraftBroadcast(draft.id);
		expect(getDraftBroadcasts()).toEqual([]);
	});

	it("drops seeded copies and fake metrics left by earlier builds", () => {
		localStorage.setItem(
			LEGACY_KEY,
			JSON.stringify([
				{
					id: "broadcast-ext-live-02",
					type: "banner",
					title: "STALE COPY",
					content: "stale",
					level: "accent",
					target: "all",
					active: true,
					createdAt: 1,
					impressions: 4892,
					clicks: 614,
					dismissible: true,
				},
				{
					id: "broadcast-engine-release-02",
					type: "banner",
					title: "OLD SEED",
					content: "seed",
					level: "info",
					target: "convert",
					active: true,
					createdAt: 1,
					impressions: 1204,
					clicks: 89,
					dismissible: true,
				},
				{
					id: "bc-admin-made",
					type: "banner",
					title: "ADMIN CREATED",
					content: "kept as a draft",
					level: "info",
					target: "all",
					active: false,
					createdAt: 2,
					impressions: 7,
					clicks: 1,
					dismissible: true,
				},
			]),
		);

		const drafts = getDraftBroadcasts();
		expect(drafts.map((d) => d.id)).toEqual(["bc-admin-made"]);
		expect(drafts[0]).not.toHaveProperty("impressions");
		expect(drafts[0]?.draft).toBe(true);
		expect(localStorage.getItem(LEGACY_KEY)).toBeNull();

		// The stale local copy can no longer override the published entry.
		const live = getActiveBroadcastsForPath("/");
		expect(live.some((b) => b.title === "STALE COPY")).toBe(false);
		expect(
			getActiveBroadcastsForPath("/convert").some(
				(b) => b.id === "broadcast-engine-release-02",
			),
		).toBe(false);
	});

	it("builds a paste-ready publish snippet without draft-only fields", () => {
		const draft = createDraftBroadcast(draftInput("SNIPPET TEST"));
		const snippet = buildPublishSnippet(draft);
		expect(snippet.endsWith(",")).toBe(true);
		const parsed = JSON.parse(snippet.slice(0, -1));
		expect(parsed).toMatchObject({
			id: draft.id,
			title: "SNIPPET TEST",
			active: true,
		});
		expect(parsed).not.toHaveProperty("draft");
	});

	it("filters by path and honours dismissals", () => {
		const homeOnly = createDraftBroadcast(draftInput("HOME ONLY", "home"));
		const convertOnly = createDraftBroadcast(
			draftInput("CONVERT ONLY", "convert"),
		);

		const onHome = getActiveBroadcastsForPath("/").map((b) => b.id);
		expect(onHome).toContain(homeOnly.id);
		expect(onHome).not.toContain(convertOnly.id);
		expect(getActiveBroadcastsForPath("/convert").map((b) => b.id)).toContain(
			convertOnly.id,
		);

		dismissBroadcast(homeOnly.id);
		expect(getActiveBroadcastsForPath("/").map((b) => b.id)).not.toContain(
			homeOnly.id,
		);

		const published = PUBLISHED_BROADCASTS[0];
		if (published) {
			dismissBroadcast(published.id);
			expect(
				getActiveBroadcastsForPath("/").some((b) => b.id === published.id),
			).toBe(false);
		}
	});

	it("hides expired broadcasts", () => {
		createDraftBroadcast({ ...draftInput("EXPIRED"), expiresAt: 1000 });
		expect(
			getActiveBroadcastsForPath("/", 2000).some((b) => b.title === "EXPIRED"),
		).toBe(false);
	});
});
