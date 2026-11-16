import { describe, expect, it, vi } from "vitest";
import {
	applyExtensionCors,
	checkRateLimit,
	escapeHtml,
	isValidEmail,
	mailLayout,
	truncate,
	unsubscribeToken,
	verifyAdminSecret,
	verifyUnsubscribeToken,
} from "./mail";

describe("mail lib", () => {
	it("validates emails", () => {
		expect(isValidEmail("hello@convrtr.mreshank.com")).toBe(true);
		expect(isValidEmail("bad")).toBe(false);
		expect(isValidEmail("a@b")).toBe(false);
		expect(isValidEmail(`${"a".repeat(250)}@x.com`)).toBe(false);
	});

	it("truncates and escapes", () => {
		expect(truncate("abcdef", 4)).toBe("abcd…");
		expect(truncate("abc", 4)).toBe("abc");
		expect(escapeHtml('<b>"&"</b>')).toBe(
			"&lt;b&gt;&quot;&amp;&quot;&lt;/b&gt;",
		);
	});

	it("renders layout without injecting HTML", () => {
		const html = mailLayout({
			eyebrow: "TEST",
			title: "<script>",
			bodyHtml: "<p>hi</p>",
		});
		expect(html).toContain("&lt;script&gt;");
		// bodyHtml is trusted admin/authored HTML by contract
		expect(html).toContain("<p>hi</p>");
	});

	it("rate limits per key", () => {
		const key = `test-${Date.now()}-${Math.random()}`;
		expect(checkRateLimit(key, 2, 60_000)).toBe(true);
		expect(checkRateLimit(key, 2, 60_000)).toBe(true);
		expect(checkRateLimit(key, 2, 60_000)).toBe(false);
	});

	it("keeps counting once the limiter's key map is full", () => {
		for (let i = 0; i < 5001; i++) checkRateLimit(`fill-${i}`, 5, 60_000);
		const key = `after-full-${Math.random()}`;
		expect(checkRateLimit(key, 1, 60_000)).toBe(true);
		expect(checkRateLimit(key, 1, 60_000)).toBe(false);
	});

	it("verifies admin secret fail-closed", () => {
		vi.stubEnv("ADMIN_API_SECRET", "");
		expect(verifyAdminSecret({ headers: { authorization: "Bearer x" } })).toBe(
			false,
		);
		vi.stubEnv("ADMIN_API_SECRET", "s3cret");
		expect(
			verifyAdminSecret({ headers: { authorization: "Bearer s3cret" } }),
		).toBe(true);
		expect(
			verifyAdminSecret({ headers: { authorization: "Bearer wrong" } }),
		).toBe(false);
		expect(verifyAdminSecret({ headers: {} })).toBe(false);
		// Prefixes and longer guesses fail like any other wrong value.
		expect(
			verifyAdminSecret({ headers: { authorization: "Bearer s3cre" } }),
		).toBe(false);
		expect(
			verifyAdminSecret({ headers: { authorization: "Bearer s3cretX" } }),
		).toBe(false);
		expect(verifyAdminSecret({ headers: { authorization: "Bearer " } })).toBe(
			false,
		);
		vi.unstubAllEnvs();
	});

	it("signs unsubscribe links per address", () => {
		vi.stubEnv("RESEND_API_KEY", "key-1");
		const token = unsubscribeToken("A@Example.com ");
		expect(verifyUnsubscribeToken("a@example.com", token)).toBe(true);
		expect(verifyUnsubscribeToken("b@example.com", token)).toBe(false);
		expect(verifyUnsubscribeToken("a@example.com", "")).toBe(false);
		expect(verifyUnsubscribeToken("a@example.com", undefined)).toBe(false);
		vi.stubEnv("UNSUBSCRIBE_SECRET", "rotated");
		expect(verifyUnsubscribeToken("a@example.com", token)).toBe(false);
		vi.unstubAllEnvs();
	});

	it("allows CORS only for chrome extension origins", () => {
		const headers: Record<string, string> = {};
		const res = {
			setHeader: (k: string, v: string) => {
				headers[k] = v;
			},
			status: () => ({ end: () => undefined }),
		};
		applyExtensionCors(
			{ method: "POST", headers: { origin: "https://evil.example" } },
			res,
		);
		expect(headers["Access-Control-Allow-Origin"]).toBeUndefined();
		const origin = `chrome-extension://${"p".repeat(32)}`;
		const handled = applyExtensionCors(
			{ method: "OPTIONS", headers: { origin } },
			res,
		);
		expect(handled).toBe(true);
		expect(headers["Access-Control-Allow-Origin"]).toBe(origin);
	});
});
