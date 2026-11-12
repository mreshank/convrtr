import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AdminDashboardPage,
	contactsToCSV,
	describeCampaignResult,
	rosterFromResponse,
} from "../templates/AdminDashboardPage";

vi.mock("@clerk/react", () => ({
	useUser: () => ({ isSignedIn: false, user: null, isLoaded: true }),
}));

vi.mock("@/lib/admin-auth", () => ({
	SUPER_ADMIN_EMAILS: ["admin@example.com"],
	hasLocalAdminOverride: () => true,
	isSuperAdminUser: () => false,
	verifyAdminPasskey: () => false,
}));

const SECRET_KEY = "convrtr_admin_api_secret";

type Call = {
	url: string;
	method: string;
	body: Record<string, unknown> | null;
};

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function stubServer(route: (call: Call) => Response): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const call: Call = {
				url: typeof input === "string" ? input : String(input),
				method: init?.method ?? "GET",
				body: init?.body ? JSON.parse(String(init.body)) : null,
			};
			calls.push(call);
			return route(call);
		}),
	);
	return calls;
}

const CONTACTS = [
	{
		email: "real@visitor.dev",
		createdAt: "2026-11-01T00:00:00Z",
		unsubscribed: false,
	},
	{
		email: "gone@visitor.dev",
		createdAt: "2026-10-01T00:00:00Z",
		unsubscribed: true,
	},
];

describe("admin API response handling", () => {
	it("maps every roster response to an explicit state", () => {
		expect(
			rosterFromResponse({
				status: 200,
				data: { ok: true, contacts: CONTACTS },
			}),
		).toEqual({ kind: "ready", contacts: CONTACTS });
		expect(rosterFromResponse({ status: 401, data: {} }).kind).toBe(
			"unauthorized",
		);
		expect(
			rosterFromResponse({
				status: 503,
				data: { error: "unset", audienceConfigured: false },
			}).kind,
		).toBe("no-audience");
		expect(rosterFromResponse({ status: 0, data: {} }).kind).toBe("error");
		expect(rosterFromResponse({ status: 502, data: { error: "x" } })).toEqual({
			kind: "error",
			message: "x",
		});
	});

	it("reports a partial campaign as partial, never as a plain failure", () => {
		const outcome = describeCampaignResult({
			status: 502,
			data: { error: "stopped", sent: 100, total: 250, failedAtChunk: 1 },
		});
		expect(outcome.type).toBe("error");
		expect(outcome.sent).toBe(100);
		expect(outcome.text).toContain("SENT 100 OF 250");
		expect(outcome.text).toContain("CHUNK 2");
		expect(outcome.text).toContain("DO NOT RESEND BLINDLY");
	});

	it("escapes quotes in exported CSV", () => {
		const csv = contactsToCSV([
			{ email: 'a"b@x.dev', createdAt: "", unsubscribed: false },
		]);
		expect(csv.split("\n")[1]).toBe('"a""b@x.dev","active",""');
	});
});

describe("AdminDashboardPage", () => {
	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("shows real audience counts and no invented subscriber numbers", async () => {
		sessionStorage.setItem(SECRET_KEY, "s3cret");
		const calls = stubServer(() => json({ ok: true, contacts: CONTACTS }));
		render(<AdminDashboardPage />);

		await screen.findByText(/1 ACTIVE, 1 UNSUBSCRIBED/);
		expect(calls[0]).toMatchObject({ url: "/api/subscribers", method: "GET" });
		expect(document.body.textContent).not.toMatch(/1,420|1420|benchmark/i);

		fireEvent.click(screen.getByRole("button", { name: /^Subscribers \(2\)/ }));
		expect(screen.getByText("real@visitor.dev")).toBeTruthy();
		expect(screen.getByText("gone@visitor.dev")).toBeTruthy();
		expect(document.body.textContent).not.toContain("acme-systems");
	});

	it("tells the admin when the audience is not configured", async () => {
		sessionStorage.setItem(SECRET_KEY, "s3cret");
		stubServer(() => json({ error: "unset", audienceConfigured: false }, 503));
		render(<AdminDashboardPage />);
		expect(
			await screen.findByText(/RESEND_AUDIENCE_ID IS NOT SET IN VERCEL/),
		).toBeTruthy();
	});

	it("asks for the secret instead of showing an empty list", async () => {
		const calls = stubServer(() => json({}));
		render(<AdminDashboardPage />);
		expect(await screen.findByText(/NOT CONNECTED/)).toBeTruthy();
		expect(calls).toHaveLength(0);
	});

	it("reports a rejected add instead of logging success", async () => {
		sessionStorage.setItem(SECRET_KEY, "s3cret");
		stubServer((call) =>
			call.method === "GET"
				? json({ ok: true, contacts: [] })
				: json({ error: "Subscribe failed" }, 502),
		);
		render(<AdminDashboardPage />);
		await screen.findByText(/0 ACTIVE, 0 UNSUBSCRIBED/);
		fireEvent.click(screen.getByRole("button", { name: /^Subscribers/ }));

		fireEvent.change(screen.getByLabelText("New subscriber email"), {
			target: { value: "new@visitor.dev" },
		});
		fireEvent.click(screen.getByRole("button", { name: /Add Subscriber/ }));

		expect(
			await screen.findByText(
				/ADD FAILED FOR new@visitor.dev: Subscribe failed/,
			),
		).toBeTruthy();
		expect(
			(screen.getByLabelText("New subscriber email") as HTMLInputElement).value,
		).toBe("new@visitor.dev");
	});

	it("dry-runs the campaign, sends only on confirm, and reports partial sends", async () => {
		sessionStorage.setItem(SECRET_KEY, "s3cret");
		const calls = stubServer((call) => {
			if (call.url === "/api/subscribers")
				return json({ ok: true, contacts: CONTACTS });
			if (call.body?.dryRun === true)
				return json({ ok: true, recipients: 250 });
			return json(
				{ error: "stopped", sent: 100, total: 250, failedAtChunk: 1 },
				502,
			);
		});
		render(<AdminDashboardPage />);
		await screen.findByText(/1 ACTIVE, 1 UNSUBSCRIBED/);
		fireEvent.click(screen.getByRole("button", { name: "Email Dispatcher" }));

		fireEvent.change(screen.getByLabelText("Campaign subject"), {
			target: { value: "Release notes" },
		});
		fireEvent.change(screen.getByLabelText("Campaign body"), {
			target: { value: "Body text here" },
		});
		fireEvent.click(screen.getByRole("button", { name: /Dry Run/ }));

		await screen.findByText(/DRY RUN: 250 ACTIVE RECIPIENTS/);
		const campaignCalls = () => calls.filter((c) => c.url === "/api/campaign");
		expect(campaignCalls()).toHaveLength(1);
		expect(campaignCalls()[0]?.body).toMatchObject({ dryRun: true });

		fireEvent.click(
			screen.getByRole("button", { name: /Confirm: Send to 250 recipients/ }),
		);
		await screen.findByText(/PARTIAL DISPATCH: SENT 100 OF 250/);
		expect(campaignCalls()).toHaveLength(2);
		const sendBody = campaignCalls()[1]?.body ?? {};
		expect(sendBody).not.toHaveProperty("recipients");
		expect(sendBody).not.toHaveProperty("dryRun");
		expect(screen.getByText(/PARTIAL \/\/ 100 sent/)).toBeTruthy();
	});

	it("labels the ticket list as this browser only", async () => {
		stubServer(() => json({}));
		render(<AdminDashboardPage />);
		fireEvent.click(screen.getByRole("button", { name: /^Support Tickets/ }));
		expect(screen.getByText(/TICKETS FILED FROM THIS BROWSER/)).toBeTruthy();
		expect(screen.getByText(/QUEUED = DELIVERY FAILED/)).toBeTruthy();
	});
});
