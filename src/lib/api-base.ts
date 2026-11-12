import { SITE } from "@/lib/site";

/**
 * Resolves a first-party function path (`/api/send`, `/api/subscribe`).
 *
 * On the website the relative path is same-origin. The extension renders the
 * same React surfaces from a chrome-extension:// page, where a relative
 * `/api/send` resolves inside the extension package and every request is
 * lost, so there it must target the public site (which allows the
 * extension's origin via CORS).
 */
export function apiUrl(path: `/api/${string}`): string {
	if (typeof window === "undefined") return path;
	const protocol = window.location?.protocol;
	if (protocol === "http:" || protocol === "https:") return path;
	return `${SITE}${path}`;
}

/** True when running inside the extension rather than on the website. */
export function isExtensionContext(): boolean {
	if (typeof window === "undefined") return false;
	return window.location?.protocol === "chrome-extension:";
}
