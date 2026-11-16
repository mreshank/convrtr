"use client";

import { useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
	readonly platforms: string[];
	readonly userChoice: Promise<{
		outcome: "accepted" | "dismissed";
		platform: string;
	}>;
	prompt(): Promise<void>;
}

export const PWA_DISMISSED_KEY = "convrtr_pwa_dismissed";

function readDismissed(): boolean {
	try {
		return window.localStorage.getItem(PWA_DISMISSED_KEY) === "true";
	} catch {
		// Storage blocked (private mode, site data disabled): show the banner.
		return false;
	}
}

function isInstalledApp(): boolean {
	try {
		if (window.matchMedia?.("(display-mode: standalone)").matches) return true;
	} catch {
		// matchMedia missing or refusing the query: fall through.
	}
	return (
		"standalone" in window.navigator &&
		(window.navigator as unknown as { standalone?: boolean }).standalone ===
			true
	);
}

export function PwaInstallBanner() {
	const [deferredPrompt, setDeferredPrompt] =
		useState<BeforeInstallPromptEvent | null>(null);
	const [dismissed, setDismissed] = useState(false);
	const [installed, setInstalled] = useState(false);

	useEffect(() => {
		if (isInstalledApp()) {
			setInstalled(true);
			return;
		}
		setDismissed(readDismissed());

		const handleBeforeInstall = (e: Event) => {
			e.preventDefault();
			setDeferredPrompt(e as BeforeInstallPromptEvent);
		};
		const handleInstalled = () => {
			setInstalled(true);
			setDeferredPrompt(null);
		};

		window.addEventListener("beforeinstallprompt", handleBeforeInstall);
		window.addEventListener("appinstalled", handleInstalled);
		return () => {
			window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
			window.removeEventListener("appinstalled", handleInstalled);
		};
	}, []);

	const handleInstall = async () => {
		const promptEvent = deferredPrompt;
		if (!promptEvent) return;
		// A deferred prompt can be shown once. Drop it before awaiting so a
		// second click cannot call prompt() again (InvalidStateError); the
		// browser fires a fresh beforeinstallprompt if installing is still
		// possible after a refusal.
		setDeferredPrompt(null);
		try {
			await promptEvent.prompt();
			await promptEvent.userChoice;
		} catch {
			// The browser refused to show the prompt; nothing else to do.
		}
	};

	const handleDismiss = () => {
		setDismissed(true);
		try {
			window.localStorage.setItem(PWA_DISMISSED_KEY, "true");
		} catch {
			// Storage unavailable: hidden for this page view only.
		}
	};

	if (installed || dismissed || !deferredPrompt) {
		return null;
	}

	return (
		<section
			aria-label="Application Installation"
			className="w-full border-b border-rule bg-surface text-ink px-4 py-2.5 flex items-center justify-between gap-4 flex-wrap"
		>
			<div className="flex items-center gap-3">
				<span
					className="w-2 h-2 rounded-full bg-accent inline-block shrink-0"
					aria-hidden="true"
				/>
				<span className="mono text-xs tracking-wider text-ink font-medium">
					{"PWA READY // INSTALL FOR NATIVE OFFLINE DESKTOP & MOBILE USE"}
				</span>
			</div>
			<div className="flex items-center gap-2">
				<button
					type="button"
					onClick={handleInstall}
					className="mono text-xs px-3 py-1 rounded-[var(--radius-control)] bg-ink text-ground font-medium hover:opacity-90 transition-opacity cursor-pointer border border-ink"
				>
					INSTALL APP ➔
				</button>
				<button
					type="button"
					onClick={handleDismiss}
					className="mono text-xs px-2.5 py-1 rounded-[var(--radius-control)] text-ink-muted hover:text-ink transition-colors cursor-pointer border border-rule bg-transparent"
				>
					DISMISS
				</button>
			</div>
		</section>
	);
}
