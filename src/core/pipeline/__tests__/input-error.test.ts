import { describe, expect, it } from "vitest";
import { errorCodeOf, InputError } from "../input-error";

describe("errorCodeOf", () => {
	it("keeps the code an engine assigned to a bad input", () => {
		expect(
			errorCodeOf(new InputError("UNSUPPORTED_INPUT", "not this format")),
		).toBe("UNSUPPORTED_INPUT");
		expect(errorCodeOf(new InputError("CORRUPT_INPUT", "truncated"))).toBe(
			"CORRUPT_INPUT",
		);
		// Duck-typed, so a copy from another bundle chunk still counts.
		expect(errorCodeOf({ code: "OUT_OF_MEMORY", message: "x" })).toBe(
			"OUT_OF_MEMORY",
		);
	});

	it("treats everything else as an engine failure", () => {
		expect(errorCodeOf(new Error("wasm trap"))).toBe("ENGINE_FAILURE");
		expect(errorCodeOf(new DOMException("x", "DataError"))).toBe(
			"ENGINE_FAILURE",
		);
		expect(errorCodeOf({ code: "ERR_MODULE_NOT_FOUND" })).toBe(
			"ENGINE_FAILURE",
		);
		expect(errorCodeOf({ code: "USER_CANCELLED" })).toBe("ENGINE_FAILURE");
		expect(errorCodeOf("boom")).toBe("ENGINE_FAILURE");
	});
});
