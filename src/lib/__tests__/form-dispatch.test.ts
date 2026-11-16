import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildMailtoUrl,
	buildTicketMarkdown,
	dispatchFormSubmission,
	enqueueSubmission,
	flushPendingSubmissions,
	getPendingQueue,
	getVisiblePendingCount,
} from "../form-dispatch";

describe("form-dispatch", () => {
	it("builds clean markdown ticket", () => {
		const md = buildTicketMarkdown({
			type: "feedback",
			topicOrCategory: "format",
			rating: 5,
			name: "Test User",
			email: "test@example.com",
			message: "Please add WebP lossless profile engine",
			recentError: "Test conversion failed at frame 120",
			diagnosticReportMarkdown: "### SYSTEM DIAGNOSTIC AUDIT\n- PASS",
		});

		expect(md).toContain("# [CONVRTR] FEEDBACK: FORMAT");
		expect(md).toContain("**Rating**: 5/5");
		expect(md).toContain("**Sender**: Test User");
		expect(md).toContain("**Contact Email**: test@example.com");
		expect(md).toContain("Please add WebP lossless profile engine");
		expect(md).toContain("Test conversion failed at frame 120");
		expect(md).toContain("SYSTEM DIAGNOSTIC AUDIT");
	});

	it("builds valid mailto link", () => {
		const mailto = buildMailtoUrl({
			type: "contact",
			topicOrCategory: "security",
			message: "Sandbox boundary audit notice",
		});

		expect(mailto.startsWith("mailto:contact@mreshank.com?")).toBe(true);
		expect(mailto).toContain(encodeURIComponent("[INQUIRY SECURITY]"));
		expect(mailto).toContain(
			encodeURIComponent("Sandbox boundary audit notice"),
		);
	});
});

/**
 * Every test below stubs `fetch`. An earlier version called the real
 * dispatcher unmocked, so each `vitest` run posted "Offline test feedback"
 * to the live FormSubmit inbox and buried real submissions under noise.
 */
describe("form-dispatch delivery", () => {
	const payload = {
		type: "feedback" as const,
		topicOrCategory: "general",
		message: "Mocked delivery feedback",
	};

	function json(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}

	type Route = (url: string) => Response | Promise<Response>;

	function stubFetch(route: Route) {
		const calls: string[] = [];
		const fn = vi.fn(async (input: RequestInfo | URL) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url;
			calls.push(url);
			return route(url);
		});
		vi.stubGlobal("fetch", fn);
		return calls;
	}

	beforeEach(() => {
		localStorage.clear();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("delivers through the Resend intake and skips the fallback", async () => {
		const calls = stubFetch(() => json({ ok: true, via: "resend" }));
		const result = await dispatchFormSubmission(payload);
		expect(result.mode).toBe("online_transmitted");
		expect(calls).toEqual(["/api/send"]);
		expect(getPendingQueue()).toHaveLength(0);
	});

	it("falls back to the form service when the intake function crashes", async () => {
		const calls = stubFetch((url) =>
			url === "/api/send"
				? new Response("FUNCTION_INVOCATION_FAILED", { status: 500 })
				: json({ success: "true", message: "submitted" }),
		);
		const result = await dispatchFormSubmission(payload);
		expect(result.mode).toBe("online_transmitted");
		expect(calls).toHaveLength(2);
		expect(calls[1]).toContain("formsubmit.co");
	});

	it("does not treat a 200 HTML page at /api/send as a delivery", async () => {
		const calls = stubFetch((url) =>
			url === "/api/send"
				? new Response("<!doctype html><title>404</title>", { status: 200 })
				: json({ success: "true" }),
		);
		await dispatchFormSubmission(payload);
		expect(calls).toHaveLength(2);
	});

	it("queues and reports failure when the form service refuses with HTTP 200", async () => {
		stubFetch((url) =>
			url === "/api/send"
				? new Response("", { status: 503 })
				: json({
						success: "false",
						message: "This form needs Activation.",
					}),
		);
		const result = await dispatchFormSubmission(payload);
		expect(result.success).toBe(false);
		expect(result.mode).toBe("failed");
		expect(getPendingQueue()).toHaveLength(1);
		expect(result.ticketMarkdown).toContain("Mocked delivery feedback");
	});

	it("queues and reports failure when every endpoint is unreachable", async () => {
		stubFetch(() => {
			throw new TypeError("Failed to fetch");
		});
		const result = await dispatchFormSubmission(payload);
		expect(result.mode).toBe("failed");
		expect(getPendingQueue()).toHaveLength(1);
	});

	it("keeps refused items in the queue when flushing", async () => {
		stubFetch(() => {
			throw new TypeError("Failed to fetch");
		});
		await dispatchFormSubmission(payload);
		expect(getPendingQueue()).toHaveLength(1);

		stubFetch((url) =>
			url === "/api/send"
				? new Response("", { status: 500 })
				: json({ success: "false" }),
		);
		const refused = await flushPendingSubmissions();
		expect(refused).toEqual({ flushedCount: 0, failedCount: 1 });
		expect(getPendingQueue()).toHaveLength(1);

		stubFetch(() => json({ ok: true }));
		const flushed = await flushPendingSubmissions();
		expect(flushed).toEqual({ flushedCount: 1, failedCount: 0 });
		expect(getPendingQueue()).toHaveLength(0);
	});

	it("sends only what the visitor provided to the form service, subject included", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input) === "/api/send") {
					return new Response("", { status: 503 });
				}
				bodies.push(JSON.parse(String(init?.body)));
				return json({ success: "true" });
			}),
		);
		await dispatchFormSubmission({
			type: "contact",
			topicOrCategory: "security",
			subject: "Sandbox question",
			message: "How is the worker isolated?",
		});
		const body = bodies[0] ?? {};
		expect(body.subject).toBe("Sandbox question");
		expect(String(body._subject)).toContain("Sandbox question");
		for (const absent of [
			"name",
			"email",
			"_replyto",
			"recent_error",
			"diagnostics",
			"rating",
		]) {
			expect(body).not.toHaveProperty(absent);
		}
		expect(JSON.stringify(body)).not.toContain("unspecified@convrtr.app");
	});

	it("keeps items queued while a flush is running", async () => {
		enqueueSubmission(payload);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		stubFetch(async () => {
			await gate;
			return json({ ok: true });
		});
		const flushing = flushPendingSubmissions();
		// Another submission lands mid-flush (e.g. from a second tab).
		enqueueSubmission({ ...payload, message: "written during flush" });
		release();
		const result = await flushing;
		expect(result.flushedCount).toBe(1);
		const left = getPendingQueue();
		expect(left).toHaveLength(1);
		expect(left[0]?.message).toBe("written during flush");
	});

	it("shares one run between concurrent flush calls", async () => {
		enqueueSubmission(payload);
		const calls = stubFetch(() => json({ ok: true }));
		const [a, b] = await Promise.all([
			flushPendingSubmissions(),
			flushPendingSubmissions(),
		]);
		expect(a).toEqual(b);
		expect(calls).toEqual(["/api/send"]);
	});

	it("flushes queue items written by older builds without ids", async () => {
		localStorage.setItem(
			"convrtr_pending_submissions",
			JSON.stringify([{ ...payload, queuedAt: "2026-10-01T00:00:00.000Z" }]),
		);
		stubFetch(() => json({ ok: true }));
		const result = await flushPendingSubmissions();
		expect(result).toEqual({ flushedCount: 1, failedCount: 0 });
		expect(getPendingQueue()).toHaveLength(0);
	});

	/** Records the JSON body of every intake call. */
	function stubIntake(
		answer: (attempt: number) => Response | Promise<Response>,
	) {
		const bodies: Array<Record<string, unknown>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : String(input);
				if (url !== "/api/send") return json({ success: "false" });
				bodies.push(JSON.parse(String(init?.body)));
				return answer(bodies.length);
			}),
		);
		return bodies;
	}

	it("saves a message before sending it, so closing the tab cannot lose it", async () => {
		let answer: (res: Response) => void = () => {};
		stubIntake(
			() =>
				new Promise<Response>((resolve) => {
					answer = resolve;
				}),
		);
		const sending = dispatchFormSubmission(payload);
		await vi.waitFor(() => expect(getPendingQueue()).toHaveLength(1));
		// Owned by the send in flight: not offered for retry, not shown as
		// pending to the visitor while the spinner is still up.
		expect(getPendingQueue()[0]?.sendingUntil).toBeGreaterThan(Date.now());
		expect(getVisiblePendingCount()).toBe(0);
		answer(json({ ok: true }));
		const result = await sending;
		expect(result.mode).toBe("online_transmitted");
		expect(getPendingQueue()).toHaveLength(0);
	});

	it("hands a failed send to the retry queue at once", async () => {
		stubIntake(() => new Response("", { status: 503 }));
		const result = await dispatchFormSubmission(payload);
		expect(result.queued).toBe(true);
		expect(getPendingQueue()[0]?.sendingUntil).toBeUndefined();
		expect(getVisiblePendingCount()).toBe(1);
	});

	it("sends the same submission id and time on every attempt", async () => {
		const bodies = stubIntake((attempt) =>
			attempt === 1 ? new Response("", { status: 503 }) : json({ ok: true }),
		);
		await dispatchFormSubmission(payload);
		await flushPendingSubmissions();
		expect(bodies).toHaveLength(2);
		const [first, retry] = bodies;
		expect(first?.submissionId).toMatch(/^q_/);
		expect(retry?.submissionId).toBe(first?.submissionId);
		expect(retry?.submittedAt).toBe(first?.submittedAt);
		expect(getPendingQueue()).toHaveLength(0);
	});

	it("retries only a few automatic reports per flush, and every visible one", async () => {
		for (let i = 0; i < 6; i++) {
			enqueueSubmission({ ...payload, message: `auto ${i}` }, { silent: true });
		}
		enqueueSubmission({ ...payload, message: "typed by the visitor" });
		const bodies = stubIntake(() => json({ ok: true }));
		const result = await flushPendingSubmissions();
		expect(bodies.map((b) => b.message)).toContain("typed by the visitor");
		expect(result.flushedCount).toBe(5);
		const left = getPendingQueue();
		expect(left).toHaveLength(2);
		expect(left.every((q) => q.silent)).toBe(true);
	});

	it("reports a flush held by another tab as busy, not failed", async () => {
		enqueueSubmission(payload);
		const calls = stubFetch(() => json({ ok: true }));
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
		const result = await flushPendingSubmissions();
		expect(result.busy).toBe(true);
		expect(calls).toHaveLength(0);
		expect(getPendingQueue()).toHaveLength(1);
	});
});
