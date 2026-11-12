import { describe, expect, it, vi } from "vitest";

describe("vitest network guard", () => {
	it("blocks unmocked absolute and relative requests", async () => {
		await expect(fetch("https://formsubmit.co/ajax/x")).rejects.toThrow(
			/network guard/,
		);
		await expect(fetch("/api/send", { method: "POST" })).rejects.toThrow(
			/network guard/,
		);
	});

	it("survives vi.unstubAllGlobals()", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("stubbed")),
		);
		expect(await (await fetch("/anything")).text()).toBe("stubbed");
		vi.unstubAllGlobals();
		await expect(fetch("https://example.com")).rejects.toThrow(/network guard/);
	});
});
