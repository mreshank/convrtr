import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubscribeForm } from "@/components/content/SubscribeForm";
import { getSubscribers } from "@/lib/subscriptions";

function serverAnswers(status: number, body: unknown) {
	const fetchMock = vi.fn(
		async () =>
			new Response(JSON.stringify(body), {
				status,
				headers: { "Content-Type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const CHIPS = [
	{ value: "ecosystem" as const, label: "Product Releases" },
	{ value: "releases" as const, label: "Decoder Changelogs" },
];

beforeEach(() => {
	window.localStorage.clear();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("SubscribeForm", () => {
	it("renders the header, chips, and submit", () => {
		render(
			<SubscribeForm
				eyebrow="DISPATCH // TEST"
				title="Radar"
				lede="Alerts."
				defaultChannels={["ecosystem"]}
				source="radar"
				chips={CHIPS}
				emailPlaceholder="you@lab.org"
				submitLabel="Subscribe ➔"
			/>,
		);
		expect(screen.getByText("DISPATCH // TEST")).toBeDefined();
		expect(
			screen.getByRole("button", { name: "[x] Product Releases" }),
		).toBeDefined();
		expect(screen.getByPlaceholderText("you@lab.org")).toBeDefined();
		expect(screen.getByRole("button", { name: "Subscribe ➔" })).toBeDefined();
	});

	it("confirms only after the server accepts the subscription", async () => {
		const fetchMock = serverAnswers(200, { ok: true });
		render(
			<SubscribeForm
				defaultChannels={["ecosystem"]}
				source="radar"
				chips={CHIPS}
				emailPlaceholder="you@lab.org"
				submitLabel="Subscribe ➔"
			/>,
		);
		fireEvent.change(screen.getByPlaceholderText("you@lab.org"), {
			target: { value: "researcher@lab.org" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Subscribe ➔" }));
		const status = await screen.findByRole("status");
		expect(status.textContent).toContain("Check your inbox");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(getSubscribers().map((s) => s.email)).toEqual([
			"researcher@lab.org",
		]);
	});

	it("reports failure and saves nothing when the server refuses", async () => {
		serverAnswers(502, { error: "Subscribe failed" });
		render(
			<SubscribeForm
				defaultChannels={["ecosystem"]}
				source="radar"
				chips={CHIPS}
				emailPlaceholder="you@lab.org"
				submitLabel="Subscribe ➔"
			/>,
		);
		fireEvent.change(screen.getByPlaceholderText("you@lab.org"), {
			target: { value: "researcher@lab.org" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Subscribe ➔" }));
		const status = await screen.findByRole("status");
		expect(status.textContent).toContain("not saved");
		expect(status.textContent).not.toContain("Subscribed");
		expect(getSubscribers()).toEqual([]);
	});

	it("rejects an invalid email with an error status", () => {
		render(
			<SubscribeForm
				defaultChannels={["ecosystem"]}
				source="radar"
				chips={CHIPS}
				emailPlaceholder="you@lab.org"
				submitLabel="Subscribe ➔"
			/>,
		);
		// Bypass native email validation: the component validates too.
		const input = screen.getByPlaceholderText("you@lab.org");
		fireEvent.change(input, { target: { value: "not-an-email" } });
		input.setAttribute("type", "text");
		fireEvent.click(screen.getByRole("button", { name: "Subscribe ➔" }));
		expect(screen.getByRole("status").textContent).toContain(
			"valid email address",
		);
	});

	it("never deselects the last channel", () => {
		render(
			<SubscribeForm
				defaultChannels={["ecosystem"]}
				source="radar"
				chips={CHIPS}
				emailPlaceholder="you@lab.org"
				submitLabel="Subscribe ➔"
			/>,
		);
		const chip = screen.getByRole("button", { name: "[x] Product Releases" });
		expect(chip.getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(chip);
		expect(chip.getAttribute("aria-pressed")).toBe("true");
	});

	it("dismisses the status notice", async () => {
		serverAnswers(200, { ok: true });
		render(
			<SubscribeForm
				defaultChannels={["ecosystem"]}
				source="radar"
				chips={CHIPS}
				emailPlaceholder="you@lab.org"
				submitLabel="Subscribe ➔"
			/>,
		);
		fireEvent.change(screen.getByPlaceholderText("you@lab.org"), {
			target: { value: "researcher@lab.org" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Subscribe ➔" }));
		fireEvent.click(await screen.findByRole("button", { name: "[close]" }));
		expect(screen.queryByRole("status")).toBeNull();
	});
});
