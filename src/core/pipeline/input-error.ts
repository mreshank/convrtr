import type { ErrorCode } from "./protocol";

/**
 * Thrown by an engine when the file itself is the problem, not the engine:
 * it is not the format its extension claims (`UNSUPPORTED_INPUT`), or it is
 * that format but damaged or truncated (`CORRUPT_INPUT`).
 *
 * The worker reports every other exception as `ENGINE_FAILURE`. Before this
 * existed a wrong-format file looked exactly like a crashed codec in the
 * failure reports, so real engine bugs were buried under files that could
 * never have converted (a renamed zip offered to the shapefile tool, a
 * Ximalaya download named `.xm`).
 */
export class InputError extends Error {
	readonly code: "UNSUPPORTED_INPUT" | "CORRUPT_INPUT";

	constructor(code: "UNSUPPORTED_INPUT" | "CORRUPT_INPUT", message: string) {
		super(message);
		this.name = "InputError";
		this.code = code;
	}
}

const PASS_THROUGH_CODES = new Set<ErrorCode>([
	"UNSUPPORTED_INPUT",
	"CORRUPT_INPUT",
	"OUT_OF_MEMORY",
]);

/**
 * The code a thrown value should be reported under. Duck-typed on `code`
 * rather than `instanceof`, so an error raised in a separately bundled
 * engine chunk still keeps its classification. Only codes an engine may
 * legitimately assign pass through; anything else (including DOMException's
 * numeric `code`) is an engine failure.
 */
export function errorCodeOf(error: unknown): ErrorCode {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code: unknown }).code;
		if (typeof code === "string" && PASS_THROUGH_CODES.has(code as ErrorCode)) {
			return code as ErrorCode;
		}
	}
	return "ENGINE_FAILURE";
}
