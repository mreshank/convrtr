import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Vercel compiles each `api/*.ts` function file-by-file without bundling,
 * and package.json declares `"type": "module"`, so the deployed code runs
 * under Node's ESM loader, which rejects extensionless relative specifiers.
 * `import ... from "./_lib/mail"` resolves fine under Vitest and crashed
 * every function in production with FUNCTION_INVOCATION_FAILED, before any
 * handler code ran. Relative imports in deployed files must end in `.js`.
 */
const API_DIR = join(process.cwd(), "api");

function deployedSources(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...deployedSources(full));
		} else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

const RELATIVE_SPECIFIER = /\bfrom\s+["'](\.{1,2}\/[^"']+)["']/g;

describe("api ESM import specifiers", () => {
	it("finds the deployed function sources", () => {
		expect(deployedSources(API_DIR).length).toBeGreaterThan(0);
	});

	it("uses explicit .js extensions on every relative import", () => {
		const offenders: string[] = [];
		for (const file of deployedSources(API_DIR)) {
			const src = readFileSync(file, "utf8");
			for (const match of src.matchAll(RELATIVE_SPECIFIER)) {
				const specifier = match[1] ?? "";
				if (!specifier.endsWith(".js")) {
					offenders.push(`${file.slice(API_DIR.length + 1)} -> ${specifier}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});
});
