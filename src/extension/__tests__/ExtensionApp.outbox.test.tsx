import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueSubmission, getPendingQueue } from "@/lib/form-dispatch";
import { ExtensionApp } from "../ExtensionApp";

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("ExtensionApp outbox", () => {
	it("delivers reports left in extension storage when it opens", async () => {
		// Extension storage is separate from the website's, so a report saved
		// when a popup closed mid-send can only ever be sent from here.
		enqueueSubmission(
			{
				type: "support_ticket",
				topicOrCategory: "conversion_error",
				message: "saved when the popup closed",
			},
			{ silent: true },
		);
		const fetchMock = vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);
		vi.stubGlobal("fetch", fetchMock);

		render(<ExtensionApp mode="popup" />);

		await waitFor(() => expect(getPendingQueue()).toHaveLength(0));
		const sentTo = fetchMock.mock.calls.map(([input]) => String(input));
		expect(sentTo.some((url) => url.endsWith("/api/send"))).toBe(true);
	});
});
