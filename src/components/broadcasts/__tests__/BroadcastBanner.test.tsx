import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDraftBroadcast, PUBLISHED_BROADCASTS } from "@/lib/broadcasts";
import { BroadcastBanner } from "../BroadcastBanner";

vi.mock("next/navigation", () => ({
	usePathname: () => "/",
}));

describe("BroadcastBanner", () => {
	beforeEach(() => {
		localStorage.clear();
	});

	afterEach(() => {
		cleanup();
	});

	it("shows the published banner to a visitor with no drafts", async () => {
		const published = PUBLISHED_BROADCASTS.find(
			(b) => b.active && b.target === "all",
		);
		if (!published) return;
		render(<BroadcastBanner />);
		expect(await screen.findByText(published.title)).toBeTruthy();
		expect(screen.queryByText(/DRAFT PREVIEW/)).toBeNull();
	});

	it("labels a previewing draft as visible to this browser only", async () => {
		createDraftBroadcast({
			type: "banner",
			title: "ADMIN DRAFT",
			content: "draft body",
			level: "info",
			target: "all",
			active: true,
			dismissible: true,
		});
		render(<BroadcastBanner />);
		expect(await screen.findByText("ADMIN DRAFT")).toBeTruthy();
		expect(screen.getByText(/DRAFT PREVIEW/)).toBeTruthy();
		expect(screen.getByText(/THIS BROWSER ONLY/)).toBeTruthy();
	});

	it("dismisses the banner without writing any metrics", async () => {
		const published = PUBLISHED_BROADCASTS.find(
			(b) => b.active && b.target === "all" && b.dismissible,
		);
		if (!published) return;
		render(<BroadcastBanner />);
		await screen.findByText(published.title);
		fireEvent.click(screen.getByLabelText("Dismiss announcement"));
		expect(screen.queryByText(published.title)).toBeNull();
		expect(localStorage.getItem("convrtr_broadcast_messages")).toBeNull();
	});
});
