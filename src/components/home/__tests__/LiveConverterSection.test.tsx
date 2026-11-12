import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LiveConverterSection } from "@/components/home/LiveConverterSection";

describe("LiveConverterSection", () => {
	it("runs the working converter inline instead of a simulation", () => {
		// Section 2 does its work on the page: the real instrument mounts
		// here, so dropping files converts without navigating away.
		const { container } = render(<LiveConverterSection />);
		expect(
			container.querySelector('[data-testid="master-converter"]'),
		).not.toBeNull();
	});

	it("sends nobody off-page to convert", () => {
		// The simulation's TRY LIVE link navigated away to do the work,
		// defeating the section. Shortcuts to individual tools stay, but
		// nothing here pretends to convert while linking elsewhere.
		render(<LiveConverterSection />);
		expect(screen.queryByRole("link", { name: /TRY LIVE/ })).toBeNull();
	});

	it("spans the full viewport as the section background", () => {
		// The warp fills the whole band edge to edge behind the panel: the
		// section cancels the shell gutter and stands a viewport tall.
		const { container } = render(<LiveConverterSection />);
		const section = container.querySelector(
			'section[aria-label="Live conversion"]',
		) as HTMLElement;
		expect(section).not.toBeNull();
		expect(section.style.marginInline).toBe("calc(var(--gap-md) * -1)");
		expect(section.style.minHeight).toBe("100svh");
	});
});
