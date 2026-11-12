import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	deleteSubscriber,
	exportSubscribersCSV,
	exportSubscribersJSON,
	getSubscribers,
	getSubscriptionStats,
	saveSubscribers,
	subscribeUser,
	syncSubscriptionRemote,
	toggleSubscriberStatus,
} from "../subscriptions";

describe("subscriptions", () => {
	beforeEach(() => {
		saveSubscribers([]);
	});

	it("validates email formats on subscription", () => {
		const invalid = subscribeUser("invalid-email");
		expect(invalid.success).toBe(false);

		const valid = subscribeUser("test@domain.com", ["extension"]);
		expect(valid.success).toBe(true);
		expect(valid.subscriber?.email).toBe("test@domain.com");
		expect(valid.subscriber?.channels).toEqual(["extension"]);
	});

	it("merges channels when subscribing with an existing email", () => {
		subscribeUser("test@domain.com", ["extension"]);
		const res = subscribeUser("test@domain.com", ["ecosystem"]);
		expect(res.success).toBe(true);
		expect(res.subscriber?.channels).toContain("extension");
		expect(res.subscriber?.channels).toContain("ecosystem");
	});

	it("deletes and toggles subscriber status", () => {
		const res = subscribeUser("delete-me@domain.com");
		const id = res.subscriber!.id;

		expect(getSubscribers().some((s) => s.id === id)).toBe(true);
		toggleSubscriberStatus(id);
		expect(getSubscribers().find((s) => s.id === id)?.status).toBe(
			"unsubscribed",
		);

		deleteSubscriber(id);
		expect(getSubscribers().some((s) => s.id === id)).toBe(false);
	});

	it("calculates subscription statistics", () => {
		subscribeUser("user1@domain.com", ["extension"]);
		subscribeUser("user2@domain.com", ["ecosystem"]);
		const stats = getSubscriptionStats();
		expect(stats.totalCount).toBe(2);
		expect(stats.extensionCount).toBe(1);
		expect(stats.ecosystemCount).toBe(1);
		// Real counts only; no inflated "benchmark" total.
		expect(stats).not.toHaveProperty("benchmarkWaitlistTotal");
	});

	it("exports subscribers to CSV and JSON", () => {
		subscribeUser("csv@domain.com", ["extension"]);
		const csv = exportSubscribersCSV();
		expect(csv).toContain("csv@domain.com");
		expect(csv).toContain("extension");

		const json = exportSubscribersJSON();
		expect(json).toContain("csv@domain.com");
	});
	it("never invents subscribers on an empty store", () => {
		localStorage.removeItem("convrtr_subscribers");
		expect(getSubscribers()).toEqual([]);
		expect(localStorage.getItem("convrtr_subscribers")).toBeNull();
	});

	it("purges placeholder subscribers left by earlier builds", () => {
		// Earlier builds seeded strangers' addresses as active subscribers, and
		// the admin campaign composer mails whatever this store holds.
		localStorage.setItem(
			"convrtr_subscribers",
			JSON.stringify([
				{
					id: "sub-seed-1",
					email: "dev@acme-systems.io",
					channels: ["extension"],
					subscribedAt: 1,
					status: "active",
					source: "hero",
				},
				{
					id: "sub-real",
					email: "real@domain.com",
					channels: ["extension"],
					subscribedAt: 2,
					status: "active",
					source: "hero",
				},
			]),
		);
		expect(getSubscribers().map((s) => s.email)).toEqual(["real@domain.com"]);
		expect(localStorage.getItem("convrtr_subscribers")).not.toContain(
			"acme-systems",
		);
	});

	describe("syncSubscriptionRemote", () => {
		afterEach(() => {
			vi.unstubAllGlobals();
		});

		it("is true only when the server confirms with ok:true", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(JSON.stringify({ ok: true }))),
			);
			expect(await syncSubscriptionRemote("a@b.co")).toBe(true);
		});

		it("is false for a 200 HTML page or a server error", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response("<!doctype html>", { status: 200 })),
			);
			expect(await syncSubscriptionRemote("a@b.co")).toBe(false);
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(JSON.stringify({ error: "x" }), { status: 502 }),
				),
			);
			expect(await syncSubscriptionRemote("a@b.co")).toBe(false);
		});
	});
});
