import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPendingQueue, getVisiblePendingCount } from "../form-dispatch";
import {
	buildAutoTicketMarkdown,
	clearTickets,
	consumeStagedErrorReport,
	type FailureTelemetry,
	fileAutoTicket,
	getTickets,
	resetAutoReportStateForTests,
	saveUserTicket,
	stageErrorReport,
} from "../support-tickets";

const TELEMETRY: FailureTelemetry = {
	errorCode: "ENGINE_FAILURE",
	errorMessage: "wasm trap",
	toolIds: ["image/png-to-webp"],
	failedStepIndex: 0,
	fileName: "photo.png",
	fileSize: 1024,
	inputExt: "png",
	target: "webp",
};

/** Every call answers like a deployed /api/send that accepted the email. */
function mockFetch(ok: boolean) {
	return vi.fn(
		async (_input: RequestInfo | URL, _init?: RequestInit) =>
			new Response(JSON.stringify(ok ? { ok: true } : { error: "down" }), {
				status: ok ? 200 : 502,
				headers: { "Content-Type": "application/json" },
			}),
	);
}

beforeEach(() => {
	window.localStorage.clear();
	window.sessionStorage.clear();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	resetAutoReportStateForTests();
});

function sentBodies(fetchMock: ReturnType<typeof mockFetch>) {
	return fetchMock.mock.calls.map(
		([, init]) => JSON.parse(String(init?.body)) as Record<string, string>,
	);
}

describe("support tickets", () => {
	it("files an auto ticket silently and stores it locally", async () => {
		const fetchMock = mockFetch(true);
		vi.stubGlobal("fetch", fetchMock);

		const ticket = fileAutoTicket(TELEMETRY);
		expect(ticket).not.toBeNull();
		expect(ticket?.origin).toBe("auto");
		expect(getTickets()).toHaveLength(1);

		// Email resolves async; flush microtasks.
		await vi.waitFor(() => {
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("/api/send");
		const body = JSON.parse(init.body as string);
		expect(body.type).toBe("support_ticket");
		expect(body.subject).toContain("[AUTO]");
		expect(body.diagnosticReportMarkdown).toContain("FAILURE CHAIN");
		await vi.waitFor(() => {
			expect(getTickets()[0]?.email).toBe("sent");
		});
		// Outbox: the queued copy is removed once delivery is confirmed.
		expect(getPendingQueue()).toHaveLength(0);
	});

	it("never throws when storage and network are unavailable", () => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
		expect(() => fileAutoTicket(TELEMETRY)).not.toThrow();
		expect(getTickets()).toHaveLength(1);
	});

	it("queues an undeliverable alert for silent retry instead of losing it", async () => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("down")));
		fileAutoTicket(TELEMETRY);
		await vi.waitFor(() => {
			expect(getTickets()[0]?.email).toBe("queued");
		});
		const queue = getPendingQueue();
		expect(queue).toHaveLength(1);
		expect(queue[0]?.silent).toBe(true);
		expect(queue[0]?.subject).toContain("[AUTO]");
		// Silent: the visitor's pending-messages banner does not count it.
		expect(getVisiblePendingCount()).toBe(0);
	});

	it("groups a parallel batch of failures into digests without dropping any", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const fetchMock = mockFetch(true);
		vi.stubGlobal("fetch", fetchMock);
		for (let i = 0; i < 5; i++) {
			fileAutoTicket({ ...TELEMETRY, fileName: `batch-${i}.png` });
		}
		await vi.advanceTimersByTimeAsync(10);
		// The first goes out at once; the rest wait for one grouped email.
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(11_000);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const [first, digest] = sentBodies(fetchMock);
		expect(first?.message).toContain("batch-0.png");
		expect(digest?.subject).toContain("4 failures");
		for (let i = 1; i < 5; i++) {
			expect(digest?.message).toContain(`batch-${i}.png`);
		}
		expect(getTickets()).toHaveLength(5);
	});

	it("masks personal data in what it sends but keeps the file name", async () => {
		const fetchMock = mockFetch(true);
		vi.stubGlobal("fetch", fetchMock);
		fileAutoTicket({
			...TELEMETRY,
			fileName: "holiday.png",
			errorMessage:
				"decode failed for jane.doe@example.com at /Users/jsmith/holiday.png",
			systemMarkdown: "- Card on file: 4111 1111 1111 1111",
		});
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const raw = JSON.stringify(sentBodies(fetchMock)[0]);
		expect(raw).toContain("holiday.png");
		expect(raw).toContain("[EMAIL]");
		expect(raw).toContain("/Users/[USER]/holiday.png");
		expect(raw).toContain("[CARD]");
		expect(raw).not.toContain("jane.doe@example.com");
		expect(raw).not.toContain("jsmith");
		expect(raw).not.toContain("4111 1111");
	});

	it("keeps buffered failures when the tab closes mid-burst", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		vi.stubGlobal("fetch", mockFetch(true));
		fileAutoTicket(TELEMETRY);
		fileAutoTicket({ ...TELEMETRY, fileName: "second.png" });
		await vi.advanceTimersByTimeAsync(10);
		window.dispatchEvent(new Event("pagehide"));
		const queue = getPendingQueue();
		expect(queue).toHaveLength(1);
		expect(queue[0]?.silent).toBe(true);
		expect(queue[0]?.message).toContain("second.png");
	});

	it("labels tickets filed from the extension", () => {
		const original = window.location;
		Object.defineProperty(window, "location", {
			configurable: true,
			value: { ...original, protocol: "chrome-extension:", pathname: "/" },
		});
		try {
			vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("x")));
			expect(fileAutoTicket(TELEMETRY)?.source).toBe("extension");
		} finally {
			Object.defineProperty(window, "location", {
				configurable: true,
				value: original,
			});
		}
	});

	it("reports repeat failures too, with no hourly cap", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const fetchMock = mockFetch(true);
		vi.stubGlobal("fetch", fetchMock);

		fileAutoTicket(TELEMETRY);
		await vi.advanceTimersByTimeAsync(10);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		// Same tool and error a little later: still reported.
		fileAutoTicket({ ...TELEMETRY, fileName: "other.png" });
		await vi.advanceTimersByTimeAsync(11_000);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(sentBodies(fetchMock)[1]?.message).toContain("other.png");
		expect(getTickets().every((t) => t.email === "sent")).toBe(true);
	});

	it("saves visitor tickets into the same queue", () => {
		saveUserTicket({
			topic: "conversion_error",
			summary: "webp failed",
			userMessage: "It broke on my photo",
			telemetry: { ...TELEMETRY, errorCode: "USER_REPORTED" },
		});
		const tickets = getTickets();
		expect(tickets).toHaveLength(1);
		expect(tickets[0]?.origin).toBe("user");
		expect(tickets[0]?.userMessage).toBe("It broke on my photo");
		// Delivery status is never assumed.
		expect(tickets[0]?.email).toBe("local-only");
	});

	it("clears the queue", () => {
		fileAutoTicket(TELEMETRY);
		expect(getTickets()).toHaveLength(1);
		clearTickets();
		expect(getTickets()).toHaveLength(0);
	});

	it("renders pipeline, failed step and input metadata in markdown", () => {
		const ticket = fileAutoTicket({
			...TELEMETRY,
			toolIds: ["audio/wav-to-mp3", "audio/trim-mp3"],
			failedStepIndex: 1,
			lineage: { parentName: "clip.wav", step: 2 },
		});
		expect(ticket).not.toBeNull();
		if (!ticket) throw new Error("expected a ticket");
		const md = buildAutoTicketMarkdown(ticket);
		expect(md).toContain("[audio/trim-mp3 <- FAILED]");
		expect(md).toContain("step 2 chained from `clip.wav`");
		expect(md).toContain("photo.png");
		expect(md).not.toContain("bytes of");
	});

	it("stages and consumes an error report exactly once", () => {
		expect(consumeStagedErrorReport()).toBeNull();
		stageErrorReport({
			toolId: "image/png-to-webp",
			code: "ENGINE_FAILURE",
			message: "wasm trap",
			inputName: "photo.png",
		});
		const staged = consumeStagedErrorReport();
		expect(staged?.toolId).toBe("image/png-to-webp");
		expect(consumeStagedErrorReport()).toBeNull();
	});
});
