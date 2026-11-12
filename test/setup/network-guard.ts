/**
 * Unit tests must never reach the network.
 *
 * happy-dom installs a real `fetch` and resolves relative URLs against
 * http://localhost:3000, so an unmocked call either leaves the machine or
 * hits whatever dev server is listening locally. That is how every
 * `vitest` run used to post "Offline test feedback" into the maintainer's
 * real FormSubmit inbox, burying genuine submissions.
 *
 * This replaces `fetch` by direct assignment, not `vi.stubGlobal`, on
 * purpose: tests that call `vi.unstubAllGlobals()` restore the value seen
 * before their own stub, which is this guard, never the real fetch. A
 * blocked call rejects with a TypeError, which is how a browser reports an
 * unreachable network, so code under test takes its normal failure path.
 * Tests that need a response stub `fetch` themselves.
 */

const realFetch: typeof fetch | undefined = globalThis.fetch?.bind(globalThis);

/** In-memory schemes never leave the process, so they stay usable. */
const LOCAL_SCHEME = /^(data|blob):/i;

function urlOf(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

const guardedFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
	const url = urlOf(input);
	if (realFetch && LOCAL_SCHEME.test(url)) return realFetch(input, init);
	return Promise.reject(
		new TypeError(
			`[vitest network guard] blocked unmocked fetch to ${url}. Stub fetch in this test.`,
		),
	);
}) as typeof fetch;

globalThis.fetch = guardedFetch;
if (typeof window !== "undefined" && window !== (globalThis as unknown)) {
	window.fetch = guardedFetch;
}
