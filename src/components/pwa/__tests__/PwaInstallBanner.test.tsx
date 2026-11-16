import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PWA_DISMISSED_KEY, PwaInstallBanner } from "../PwaInstallBanner";

function installPrompt(outcome: "accepted" | "dismissed" = "accepted") {
	const event = new Event("beforeinstallprompt", { cancelable: true });
	const prompt = vi.fn(async () => {});
	Object.assign(event, {
		platforms: ["web"],
		prompt,
		userChoice: Promise.resolve({ outcome, platform: "web" }),
	});
	act(() => {
		window.dispatchEvent(event);
	});
	return { event, prompt };
}

beforeEach(() => {
	window.localStorage.clear();
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("PwaInstallBanner", () => {
	it("stays hidden until the browser offers installation", () => {
		render(<PwaInstallBanner />);
		expect(screen.queryByText(/INSTALL APP/)).toBeNull();
		const { event } = installPrompt();
		expect(event.defaultPrevented).toBe(true);
		expect(screen.getByText(/INSTALL APP/)).toBeTruthy();
	});

	it("shows the browser prompt once, even if the visitor refuses it", async () => {
		render(<PwaInstallBanner />);
		const { prompt } = installPrompt("dismissed");
		await act(async () => {
			fireEvent.click(screen.getByText(/INSTALL APP/));
		});
		expect(prompt).toHaveBeenCalledTimes(1);
		// The used-up prompt cannot be shown again, so the button goes away.
		expect(screen.queryByText(/INSTALL APP/)).toBeNull();
	});

	it("hides for good once the app is installed", () => {
		render(<PwaInstallBanner />);
		installPrompt();
		act(() => {
			window.dispatchEvent(new Event("appinstalled"));
		});
		expect(screen.queryByText(/INSTALL APP/)).toBeNull();
	});

	it("remembers a dismissal", () => {
		render(<PwaInstallBanner />);
		installPrompt();
		fireEvent.click(screen.getByText("DISMISS"));
		expect(screen.queryByText(/INSTALL APP/)).toBeNull();
		expect(window.localStorage.getItem(PWA_DISMISSED_KEY)).toBe("true");

		cleanup();
		render(<PwaInstallBanner />);
		installPrompt();
		expect(screen.queryByText(/INSTALL APP/)).toBeNull();
	});

	it("still works when storage is blocked", () => {
		// With site data blocked, merely reading window.localStorage throws.
		const original = Object.getOwnPropertyDescriptor(window, "localStorage");
		Object.defineProperty(window, "localStorage", {
			configurable: true,
			get() {
				throw new DOMException("blocked", "SecurityError");
			},
		});
		try {
			expect(() => render(<PwaInstallBanner />)).not.toThrow();
			installPrompt();
			expect(screen.getByText(/INSTALL APP/)).toBeTruthy();
			expect(() => fireEvent.click(screen.getByText("DISMISS"))).not.toThrow();
			expect(screen.queryByText(/INSTALL APP/)).toBeNull();
		} finally {
			if (original) Object.defineProperty(window, "localStorage", original);
			else Reflect.deleteProperty(window, "localStorage");
		}
	});
});
