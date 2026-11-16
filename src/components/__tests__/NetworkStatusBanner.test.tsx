import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueSubmission, getPendingQueue } from "@/lib/form-dispatch";
import { NetworkStatusBanner } from "../NetworkStatusBanner";

const payload = {
	type: "feedback" as const,
	topicOrCategory: "general",
	message: "saved while the network was down",
};

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("NetworkStatusBanner", () => {
	it("delivers saved messages automatically on load", async () => {
		enqueueSubmission(payload);
		const fetchMock = vi.fn(async () => json({ ok: true }));
		vi.stubGlobal("fetch", fetchMock);
		render(<NetworkStatusBanner />);
		await waitFor(() => expect(getPendingQueue()).toHaveLength(0));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(
			await screen.findByText(/DELIVERED 1 ITEM\(S\) TO MAINTAINER/),
		).toBeTruthy();
	});

	it("says delivery failed instead of reporting zero dispatched", async () => {
		enqueueSubmission(payload);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("Failed to fetch");
			}),
		);
		render(<NetworkStatusBanner />);
		expect(await screen.findByText(/DELIVERY FAILED/)).toBeTruthy();
		expect(getPendingQueue()).toHaveLength(1);
	});

	it("shows the sync button as soon as a message is queued in this session", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("Failed to fetch");
			}),
		);
		render(<NetworkStatusBanner />);
		expect(screen.queryByText(/SYNC 1 ITEM/)).toBeNull();
		act(() => {
			enqueueSubmission(payload);
		});
		expect(await screen.findByText(/SYNC 1 ITEM/)).toBeTruthy();
	});

	it("does not surface silent automatic tickets to the visitor", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("Failed to fetch");
			}),
		);
		enqueueSubmission(payload, { silent: true });
		const { container } = render(<NetworkStatusBanner />);
		await waitFor(() => expect(getPendingQueue()).toHaveLength(1));
		expect(container.textContent ?? "").not.toMatch(/SYNC|DELIVERY FAILED/);
	});

	it("does not call it a failure when another tab is delivering", async () => {
		enqueueSubmission(payload);
		const fetchMock = vi.fn(async () => json({ ok: true }));
		vi.stubGlobal("fetch", fetchMock);
		vi.stubGlobal("navigator", {
			...navigator,
			onLine: true,
			locks: {
				request: (
					_name: string,
					_options: unknown,
					callback: (lock: null) => unknown,
				) => Promise.resolve(callback(null)),
			},
		});
		const { container } = render(<NetworkStatusBanner />);
		expect(await screen.findByText(/SYNC 1 ITEM/)).toBeTruthy();
		await act(async () => {
			await Promise.resolve();
		});
		expect(fetchMock).not.toHaveBeenCalled();
		expect(container.textContent ?? "").not.toMatch(/DELIVERY FAILED/);
	});
});
