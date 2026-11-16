import type { VercelRequest, VercelResponse } from "@vercel/node";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	emailsSend: vi.fn(),
	batchSend: vi.fn(),
	contactsCreate: vi.fn(),
	contactsRemove: vi.fn(),
	contactsUpdate: vi.fn(),
	contactsList: vi.fn(),
}));

vi.mock("resend", () => ({
	Resend: class {
		emails = { send: mocks.emailsSend };
		batch = { send: mocks.batchSend };
		contacts = {
			create: mocks.contactsCreate,
			remove: mocks.contactsRemove,
			update: mocks.contactsUpdate,
			list: mocks.contactsList,
		};
	},
}));

import { unsubscribeToken } from "../_lib/mail";
import campaignHandler from "../campaign";
import sendHandler from "../send";
import subscribeHandler from "../subscribe";
import subscribersHandler from "../subscribers";
import unsubscribeHandler from "../unsubscribe";

function makeReq(parts: {
	method?: string;
	body?: unknown;
	headers?: Record<string, string>;
	query?: Record<string, string>;
}): VercelRequest {
	return {
		method: parts.method ?? "POST",
		body: parts.body ?? {},
		headers: parts.headers ?? {},
		query: parts.query ?? {},
	} as unknown as VercelRequest;
}

interface CapturingResponse {
	capturedStatus?: number;
	payload?: unknown;
	status: (code: number) => CapturingResponse;
	json: (body: unknown) => CapturingResponse;
	send: (body: unknown) => CapturingResponse;
	setHeader: (k: string, v: string | string[]) => CapturingResponse;
	end: () => CapturingResponse;
	headers: Record<string, string | string[]>;
}

function makeRes(): CapturingResponse {
	const res = {} as CapturingResponse;
	res.status = (code: number) => {
		res.capturedStatus = code;
		return res;
	};
	res.json = (payload: unknown) => {
		res.payload = payload;
		return res;
	};
	res.send = (payload: unknown) => {
		res.payload = payload;
		return res;
	};
	res.headers = {};
	res.setHeader = (k: string, v: string | string[]) => {
		res.headers[k.toLowerCase()] = v;
		return res;
	};
	res.end = () => res;
	return res;
}

function asRes(res: CapturingResponse): VercelResponse {
	return res as unknown as VercelResponse;
}

const okEmail = { data: { id: "msg-1" }, error: null };

beforeEach(() => {
	vi.unstubAllEnvs();
	vi.stubEnv("RESEND_API_KEY", "test-key");
	vi.stubEnv("MAIL_FROM", "hello@convrtr.mreshank.com");
	vi.stubEnv("MAIL_TO", "contact@mreshank.com");
	vi.stubEnv("ADMIN_API_SECRET", "admin-secret");
	for (const fn of Object.values(mocks)) {
		fn.mockReset();
	}
	mocks.emailsSend.mockResolvedValue(okEmail);
	mocks.batchSend.mockResolvedValue({ data: [{ id: "b-1" }], error: null });
	mocks.contactsCreate.mockResolvedValue({ data: { id: "c-1" }, error: null });
	mocks.contactsRemove.mockResolvedValue({ data: {}, error: null });
	mocks.contactsUpdate.mockResolvedValue({ data: {}, error: null });
	mocks.contactsList.mockResolvedValue({
		data: { object: "list", data: [], has_more: false },
		error: null,
	});
});

// Resend's SDK resolves this shape on every API failure; it never throws.
const resendRejection = (message: string) => ({
	data: null,
	error: { name: "validation_error", statusCode: 403, message },
});

describe("/api/send", () => {
	it("rejects non-POST", async () => {
		const res = makeRes();
		await sendHandler(makeReq({ method: "GET" }), asRes(res));
		expect(res.capturedStatus).toBe(405);
	});

	it("fails closed without API key", async () => {
		vi.stubEnv("RESEND_API_KEY", "");
		const res = makeRes();
		await sendHandler(
			makeReq({ body: { type: "contact", message: "hi there" } }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(503);
	});

	it("validates type, message, email, rating", async () => {
		for (const body of [
			{ type: "nope", message: "hello world" },
			{ type: "contact", message: "x" },
			{ type: "contact", message: "hello world", email: "bad" },
			{ type: "feedback", message: "hello world", rating: 9 },
		]) {
			const res = makeRes();
			await sendHandler(makeReq({ body }), asRes(res));
			expect(res.capturedStatus).toBe(400);
		}
		expect(mocks.emailsSend).not.toHaveBeenCalled();
	});

	it("sends maintainer email plus auto-reply", async () => {
		const res = makeRes();
		await sendHandler(
			makeReq({
				body: {
					type: "support_ticket",
					topicOrCategory: "conversion_error",
					email: "user@example.com",
					message: "AVIF decode failed",
				},
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.emailsSend).toHaveBeenCalledTimes(2);
		const maintainer = mocks.emailsSend.mock.calls[0]?.[0];
		expect(maintainer.to).toBe("contact@mreshank.com");
		expect(maintainer.replyTo).toBe("user@example.com");
		const receipt = mocks.emailsSend.mock.calls[1]?.[0];
		expect(receipt.to).toBe("user@example.com");
	});

	it("rate limits abusive IPs", async () => {
		const headers = { "x-forwarded-for": "10.9.9.9" };
		let last = makeRes();
		for (let i = 0; i < 11; i++) {
			last = makeRes();
			await sendHandler(
				makeReq({
					body: { type: "contact", message: `message number ${i}` },
					headers,
				}),
				asRes(last),
			);
		}
		expect(last.capturedStatus).toBe(429);
	});

	it("reports failure when Resend rejects the maintainer email", async () => {
		mocks.emailsSend.mockResolvedValueOnce({
			data: null,
			error: {
				name: "validation_error",
				statusCode: 403,
				message: "The convrtr.mreshank.com domain is not verified.",
			},
		});
		const res = makeRes();
		await sendHandler(
			makeReq({
				body: {
					type: "feedback",
					email: "user@example.com",
					message: "real user feedback",
				},
				headers: { "x-forwarded-for": "10.7.7.7" },
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(502);
		// No receipt for a message the maintainer never got.
		expect(mocks.emailsSend).toHaveBeenCalledTimes(1);
	});

	it("still reports delivery when only the receipt email fails", async () => {
		mocks.emailsSend.mockResolvedValueOnce(okEmail).mockResolvedValueOnce({
			data: null,
			error: { name: "validation_error", statusCode: 422, message: "bad to" },
		});
		const res = makeRes();
		await sendHandler(
			makeReq({
				body: {
					type: "feedback",
					email: "user@example.com",
					message: "real user feedback",
				},
				headers: { "x-forwarded-for": "10.6.6.6" },
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
	});

	it("makes a client's retries of one message idempotent", async () => {
		const submittedAt = new Date(Date.now() - 60 * 60_000).toISOString();
		const body = {
			type: "feedback",
			email: "user@example.com",
			message: "real user feedback",
			submissionId: "q_mhx1abc_k3j9zq",
			submittedAt,
		};
		for (const ip of ["10.5.5.1", "10.5.5.2"]) {
			const res = makeRes();
			await sendHandler(
				makeReq({ body, headers: { "x-forwarded-for": ip } }),
				asRes(res),
			);
			expect(res.capturedStatus).toBe(200);
		}
		const calls = mocks.emailsSend.mock.calls;
		expect(calls).toHaveLength(4);
		const [first, firstReceipt, retry, retryReceipt] = calls;
		// Same key and byte-identical payload, so Resend sends it only once.
		expect(first?.[1]?.idempotencyKey).toMatch(/^convrtr-send-/);
		expect(retry?.[1]).toEqual(first?.[1]);
		expect(retry?.[0]).toEqual(first?.[0]);
		expect(retryReceipt?.[1]).toEqual(firstReceipt?.[1]);
		expect(firstReceipt?.[1]?.idempotencyKey).not.toBe(
			first?.[1]?.idempotencyKey,
		);
		// Stamped with when the visitor sent it, not when the retry arrived.
		expect(first?.[0].text).toContain(`Date: ${submittedAt}`);
	});

	it("never shares an idempotency key between different messages", async () => {
		for (const [ip, message] of [
			["10.5.6.1", "first message"],
			["10.5.6.2", "second message"],
		] as const) {
			await sendHandler(
				makeReq({
					body: { type: "contact", message, submissionId: "q_same_id_1" },
					headers: { "x-forwarded-for": ip },
				}),
				asRes(makeRes()),
			);
		}
		const [a, b] = mocks.emailsSend.mock.calls;
		expect(a?.[1]?.idempotencyKey).toBeTruthy();
		expect(a?.[1]?.idempotencyKey).not.toBe(b?.[1]?.idempotencyKey);
	});

	it("ignores a malformed id or an implausible submission time", async () => {
		const res = makeRes();
		await sendHandler(
			makeReq({
				body: {
					type: "contact",
					message: "hello there",
					submissionId: "<script>",
					submittedAt: "2999-01-01T00:00:00.000Z",
				},
				headers: { "x-forwarded-for": "10.5.7.1" },
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		const [payload, options] = mocks.emailsSend.mock.calls[0] ?? [];
		expect(options).toBeUndefined();
		expect(payload.text).not.toContain("2999");
	});
});

describe("/api/subscribe", () => {
	it("rejects invalid email and filters channels", async () => {
		const bad = makeRes();
		await subscribeHandler(makeReq({ body: { email: "bad" } }), asRes(bad));
		expect(bad.capturedStatus).toBe(400);

		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const good = makeRes();
		await subscribeHandler(
			makeReq({
				body: {
					email: "User@Example.com",
					channels: ["extension", "bogus"],
					source: "extension-waitlist",
				},
			}),
			asRes(good),
		);
		expect(good.capturedStatus).toBe(200);
		expect(good.payload).toMatchObject({
			email: "user@example.com",
			channels: ["extension"],
		});
		expect(mocks.emailsSend).toHaveBeenCalledTimes(1);
	});

	it("uses one channel list for the response and the welcome email", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const res = makeRes();
		await subscribeHandler(
			makeReq({
				body: { email: "c@example.com", channels: ["bogus"] },
				headers: { "x-forwarded-for": "10.5.5.1" },
			}),
			asRes(res),
		);
		expect(res.payload).toMatchObject({
			channels: ["extension", "ecosystem"],
		});
		const welcome = mocks.emailsSend.mock.calls[0]?.[0];
		expect(welcome.text).toContain("extension, ecosystem");
	});

	it("signs the welcome email's unsubscribe link and sets one-click headers", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		await subscribeHandler(
			makeReq({
				body: { email: "sig@example.com" },
				headers: { "x-forwarded-for": "10.5.5.2" },
			}),
			asRes(makeRes()),
		);
		const welcome = mocks.emailsSend.mock.calls[0]?.[0];
		const token = unsubscribeToken("sig@example.com") ?? "";
		expect(token.length).toBeGreaterThan(20);
		expect(welcome.text).toContain(`token=${encodeURIComponent(token)}`);
		expect(welcome.headers["List-Unsubscribe-Post"]).toBe(
			"List-Unsubscribe=One-Click",
		);
	});

	it("records the subscriber in the maintainer inbox when no audience is configured", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "");
		const res = makeRes();
		await subscribeHandler(
			makeReq({
				body: { email: "a@b.co", channels: ["releases"] },
				headers: { "x-forwarded-for": "10.5.5.3" },
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.contactsCreate).not.toHaveBeenCalled();
		expect(mocks.emailsSend).toHaveBeenCalledTimes(2);
		const notice = mocks.emailsSend.mock.calls[1]?.[0];
		expect(notice.to).toBe("contact@mreshank.com");
		expect(notice.text).toContain("a@b.co");
	});

	it("reports failure when Resend rejects the welcome email", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		mocks.emailsSend.mockResolvedValueOnce(
			resendRejection("domain is not verified"),
		);
		const res = makeRes();
		await subscribeHandler(
			makeReq({
				body: { email: "real@example.com" },
				headers: { "x-forwarded-for": "10.5.5.5" },
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(502);
	});

	it("welcomes the subscriber and notifies the maintainer when the audience sync is rejected", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		mocks.contactsCreate.mockResolvedValueOnce(
			resendRejection("contact already exists"),
		);
		const res = makeRes();
		await subscribeHandler(
			makeReq({
				body: { email: "again@example.com" },
				headers: { "x-forwarded-for": "10.5.5.6" },
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.emailsSend).toHaveBeenCalledTimes(2);
		expect(mocks.emailsSend.mock.calls[1]?.[0].to).toBe("contact@mreshank.com");
	});

	it("answers the extension's CORS preflight", async () => {
		const res = makeRes();
		const origin = `chrome-extension://${"a".repeat(32)}`;
		await subscribeHandler(
			makeReq({ method: "OPTIONS", headers: { origin } }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(204);
		expect(res.headers["access-control-allow-origin"]).toBe(origin);
	});
});

describe("/api/unsubscribe", () => {
	const email = "gone@example.com";
	const ipHeaders = (n: number) => ({ "x-forwarded-for": `10.4.4.${n}` });

	it("rejects invalid email", async () => {
		const res = makeRes();
		await unsubscribeHandler(makeReq({ body: { email: "bad" } }), asRes(res));
		expect(res.capturedStatus).toBe(400);
	});

	it("GET with a valid token shows a confirmation form and changes nothing", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({
				method: "GET",
				query: { email, token: unsubscribeToken(email) ?? "" },
				headers: ipHeaders(1),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(String(res.payload)).toContain('method="post"');
		expect(mocks.contactsRemove).not.toHaveBeenCalled();
		expect(mocks.emailsSend).not.toHaveBeenCalled();
	});

	it("GET without a valid token is refused", async () => {
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({
				method: "GET",
				query: { email, token: "forged" },
				headers: ipHeaders(2),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(403);
		expect(mocks.contactsRemove).not.toHaveBeenCalled();
	});

	it("POST with a valid token unsubscribes", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({
				body: { email, token: unsubscribeToken(email) },
				headers: ipHeaders(3),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.contactsRemove).toHaveBeenCalledWith({
			email,
			audienceId: "aud-1",
		});
	});

	it("accepts RFC 8058 one-click posts from mail clients", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({
				body: { "List-Unsubscribe": "One-Click" },
				query: { email, token: unsubscribeToken(email) ?? "" },
				headers: {
					...ipHeaders(4),
					"content-type": "application/x-www-form-urlencoded",
				},
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.contactsRemove).toHaveBeenCalledTimes(1);
	});

	it("POST without a token emails a confirmation link instead of acting", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({ body: { email }, headers: ipHeaders(5) }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(202);
		expect(mocks.contactsRemove).not.toHaveBeenCalled();
		const mail = mocks.emailsSend.mock.calls[0]?.[0];
		expect(mail.to).toBe(email);
		expect(mail.text).toContain("token=");
	});

	it("sends one confirmation per address per window, whoever asks", async () => {
		const target = "flood-target@example.com";
		for (const n of [21, 22, 23]) {
			const res = makeRes();
			await unsubscribeHandler(
				makeReq({ body: { email: target }, headers: ipHeaders(n) }),
				asRes(res),
			);
			// The answer never reveals that the request was throttled.
			expect(res.capturedStatus).toBe(202);
		}
		expect(mocks.emailsSend).toHaveBeenCalledTimes(1);
	});

	it("does not count a confirmation that failed to send", async () => {
		const target = "retry-after-failure@example.com";
		mocks.emailsSend.mockResolvedValueOnce(resendRejection("quota"));
		const failed = makeRes();
		await unsubscribeHandler(
			makeReq({ body: { email: target }, headers: ipHeaders(24) }),
			asRes(failed),
		);
		expect(failed.capturedStatus).toBe(502);
		const retried = makeRes();
		await unsubscribeHandler(
			makeReq({ body: { email: target }, headers: ipHeaders(25) }),
			asRes(retried),
		);
		expect(retried.capturedStatus).toBe(202);
		expect(mocks.emailsSend).toHaveBeenCalledTimes(2);
	});

	it("falls back to flagging the contact when removal is rejected", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		mocks.contactsRemove.mockResolvedValueOnce(
			resendRejection("restricted key"),
		);
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({
				body: { email, token: unsubscribeToken(email) },
				headers: ipHeaders(6),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.contactsUpdate).toHaveBeenCalledWith({
			email,
			audienceId: "aud-1",
			unsubscribed: true,
		});
	});

	it("does not claim success when Resend rejects both removal paths", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		mocks.contactsRemove.mockResolvedValue(resendRejection("restricted key"));
		mocks.contactsUpdate.mockResolvedValue(resendRejection("restricted key"));
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({
				body: { email, token: unsubscribeToken(email) },
				headers: ipHeaders(7),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(502);
		expect(mocks.emailsSend).not.toHaveBeenCalled();
	});

	it("tells the maintainer when the address is not in the audience", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "");
		const res = makeRes();
		await unsubscribeHandler(
			makeReq({
				body: { email, token: unsubscribeToken(email) },
				headers: ipHeaders(8),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.emailsSend.mock.calls[0]?.[0].to).toBe("contact@mreshank.com");
	});
});

describe("/api/subscribers", () => {
	const auth = (n: number) => ({
		authorization: "Bearer admin-secret",
		"x-forwarded-for": `10.3.3.${n}`,
	});

	it("is admin-only and fails closed", async () => {
		const res = makeRes();
		await subscribersHandler(
			makeReq({ method: "GET", headers: { authorization: "Bearer nope" } }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(401);
	});

	it("forbids caching the subscriber list anywhere", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const res = makeRes();
		await subscribersHandler(
			makeReq({ method: "GET", headers: auth(9) }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("reports a missing audience instead of an empty list", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "");
		const res = makeRes();
		await subscribersHandler(
			makeReq({ method: "GET", headers: auth(1) }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(503);
		expect(res.payload).toMatchObject({ audienceConfigured: false });
	});

	it("lists every audience contact across pages", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		mocks.contactsList
			.mockResolvedValueOnce({
				data: {
					object: "list",
					has_more: true,
					data: [
						{
							id: "c1",
							email: "one@x.com",
							created_at: "2026-11-01",
							unsubscribed: false,
						},
					],
				},
				error: null,
			})
			.mockResolvedValueOnce({
				data: {
					object: "list",
					has_more: false,
					data: [
						{
							id: "c2",
							email: "two@x.com",
							created_at: "2026-11-02",
							unsubscribed: true,
						},
					],
				},
				error: null,
			});
		const res = makeRes();
		await subscribersHandler(
			makeReq({ method: "GET", headers: auth(2) }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(res.payload).toMatchObject({
			contacts: [
				{ email: "one@x.com", unsubscribed: false },
				{ email: "two@x.com", unsubscribed: true },
			],
		});
		expect(mocks.contactsList.mock.calls[1]?.[0]).toMatchObject({
			after: "c1",
		});
	});

	it("surfaces Resend rejections on actions", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		mocks.contactsCreate.mockResolvedValueOnce(resendRejection("nope"));
		const res = makeRes();
		await subscribersHandler(
			makeReq({
				body: { action: "add", email: "new@x.com" },
				headers: auth(3),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(502);
	});

	it("unsubscribes and resubscribes through the audience flag", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
		const res = makeRes();
		await subscribersHandler(
			makeReq({
				body: { action: "unsubscribe", email: "one@x.com" },
				headers: auth(4),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(mocks.contactsUpdate).toHaveBeenCalledWith({
			email: "one@x.com",
			audienceId: "aud-1",
			unsubscribed: true,
		});
	});
});

describe("/api/campaign", () => {
	const validBody = {
		subject: "convrtr for Chrome is live",
		bodyMarkdown: "Download it today.",
	};
	const auth = (n: number) => ({
		authorization: "Bearer admin-secret",
		"x-forwarded-for": `10.2.2.${n}`,
	});
	const contacts = (emails: Array<[string, boolean]>) => ({
		data: {
			object: "list",
			has_more: false,
			data: emails.map(([email, unsubscribed], i) => ({
				id: `c${i}`,
				email,
				created_at: "2026-11-01",
				unsubscribed,
			})),
		},
		error: null,
	});

	beforeEach(() => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "aud-1");
	});

	it("requires admin secret (fail-closed)", async () => {
		vi.stubEnv("ADMIN_API_SECRET", "");
		const closed = makeRes();
		await campaignHandler(
			makeReq({ body: validBody, headers: auth(1) }),
			asRes(closed),
		);
		expect(closed.capturedStatus).toBe(401);

		vi.stubEnv("ADMIN_API_SECRET", "admin-secret");
		const wrong = makeRes();
		await campaignHandler(
			makeReq({
				body: validBody,
				headers: { authorization: "Bearer wrong" },
			}),
			asRes(wrong),
		);
		expect(wrong.capturedStatus).toBe(401);
	});

	it("validates subject and body", async () => {
		for (const [i, body] of [
			{ ...validBody, subject: "hi" },
			{ ...validBody, bodyMarkdown: "x" },
		].entries()) {
			const res = makeRes();
			await campaignHandler(
				makeReq({ body, headers: auth(10 + i) }),
				asRes(res),
			);
			expect(res.capturedStatus).toBe(400);
		}
		expect(mocks.batchSend).not.toHaveBeenCalled();
	});

	it("ignores client-supplied recipients and sends to the audience only", async () => {
		mocks.contactsList.mockResolvedValue(
			contacts([
				["a@example.com", false],
				["A@example.com", false],
				["left@example.com", true],
			]),
		);
		const res = makeRes();
		await campaignHandler(
			makeReq({
				body: { ...validBody, recipients: ["dev@acme-systems.io"] },
				headers: auth(2),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(200);
		expect(res.payload).toMatchObject({ ok: true, sent: 1 });
		const batch = mocks.batchSend.mock.calls[0]?.[0];
		expect(batch).toHaveLength(1);
		expect(batch[0].to).toBe("a@example.com");
		expect(batch[0].text).toContain("token=");
		expect(batch[0].headers["List-Unsubscribe"]).toContain(
			"/api/unsubscribe?email=a%40example.com",
		);
	});

	it("reports the real recipient count on a dry run without sending", async () => {
		mocks.contactsList.mockResolvedValue(
			contacts([
				["a@example.com", false],
				["b@example.com", false],
			]),
		);
		const res = makeRes();
		await campaignHandler(
			makeReq({ body: { ...validBody, dryRun: true }, headers: auth(3) }),
			asRes(res),
		);
		expect(res.payload).toMatchObject({ ok: true, recipients: 2 });
		expect(mocks.batchSend).not.toHaveBeenCalled();
	});

	it("rejects on the dry run what the real send would reject", async () => {
		const res = makeRes();
		await campaignHandler(
			makeReq({
				body: { subject: "Hi", bodyMarkdown: "Body text", dryRun: true },
				headers: auth(5),
			}),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(400);
		expect(mocks.contactsList).not.toHaveBeenCalled();
	});

	it("fails closed without an audience", async () => {
		vi.stubEnv("RESEND_AUDIENCE_ID", "");
		const res = makeRes();
		await campaignHandler(
			makeReq({ body: validBody, headers: auth(4) }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(503);
		expect(mocks.batchSend).not.toHaveBeenCalled();
	});

	it("says how far a partially failed campaign got", async () => {
		mocks.contactsList.mockResolvedValue(
			contacts(
				Array.from(
					{ length: 150 },
					(_, i) => [`u${i}@example.com`, false] as [string, boolean],
				),
			),
		);
		mocks.batchSend
			.mockResolvedValueOnce({ data: [], error: null })
			.mockResolvedValueOnce(resendRejection("quota"));
		const res = makeRes();
		await campaignHandler(
			makeReq({ body: validBody, headers: auth(5) }),
			asRes(res),
		);
		expect(res.capturedStatus).toBe(502);
		expect(res.payload).toMatchObject({
			sent: 100,
			total: 150,
			failedAtChunk: 1,
		});
	});
});
