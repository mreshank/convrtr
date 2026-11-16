import { describe, expect, it } from "vitest";
import { maskPii, maskPiiDeep } from "../pii-mask";

describe("maskPii", () => {
	it("masks contact details", () => {
		expect(maskPii("reply to jane.doe+x@mail.example.co.uk now")).toBe(
			"reply to [EMAIL] now",
		);
		expect(maskPii("call +1 415-555-0134 or (020) 7946 0958")).toBe(
			"call [PHONE] or [PHONE]",
		);
	});

	it("masks international numbers in any grouping, inside file names too", () => {
		for (const phone of [
			"+14155552671",
			"+44 7911 123456",
			"+91 98765 43210",
			"+91-98765-43210",
			"+33 6 12 34 56 78",
			"+49 151 23456789",
		]) {
			expect(maskPii(`ring ${phone} now`)).toBe("ring [PHONE] now");
		}
		expect(maskPii("WhatsApp Chat with +91 98765 43210.txt")).toBe(
			"WhatsApp Chat with [PHONE].txt",
		);
		// Offsets and percentages are not phone numbers.
		const notPhones = "2026-11-12T10:00:00+05:30 took +12.5% more";
		expect(maskPii(notPhones)).toBe(notPhones);
	});

	it("masks payment and identity numbers", () => {
		expect(maskPii("card 4111 1111 1111 1111 declined")).toBe(
			"card [CARD] declined",
		);
		expect(maskPii("ssn 123-45-6789")).toBe("ssn [SSN]");
		expect(maskPii("iban GB82 WEST 1234 5698 7654 32")).toBe("iban [IBAN]");
	});

	it("masks network and account identifiers", () => {
		expect(maskPii("from 192.168.1.20 and fe80:0:0:0:200:f8ff:fe21:67cf")).toBe(
			"from [IP] and [IP]",
		);
		expect(maskPii("/Users/jsmith/Desktop/a.png")).toBe(
			"/Users/[USER]/Desktop/a.png",
		);
		expect(maskPii("/home/alice/x")).toBe("/home/[USER]/x");
		expect(maskPii("C:\\Users\\John Smith\\Desktop\\a.png")).toBe(
			"C:\\Users\\[USER]\\Desktop\\a.png",
		);
		expect(maskPii("at C:\\Users\\jdoe failed")).toBe(
			"at C:\\Users\\[USER] failed",
		);
		expect(maskPii("via 2001:db8::1 and fe80::1 and ::1")).toBe(
			"via [IP] and [IP] and [IP]",
		);
		expect(maskPii("std::string threw in a::b")).toBe(
			"std::string threw in a::b",
		);
		expect(maskPii("https://x.com/f?token=abc123&w=1")).toBe(
			"https://x.com/f?token=[SECRET]&w=1",
		);
	});

	it("keeps the details that make a failure reproducible", () => {
		const ua =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";
		expect(maskPii(ua)).toBe(ua);
		const detail =
			"photo_2026-11-12.heic (4823901 bytes, .heic) failed at frame 120 after 1794489263779";
		expect(maskPii(detail)).toBe(detail);
		expect(maskPii("image/png-to-webp > ENGINE_FAILURE v0.2.1")).toBe(
			"image/png-to-webp > ENGINE_FAILURE v0.2.1",
		);
	});

	it("masks an address glued to a file name but keeps the extension", () => {
		// Where the address ends is ambiguous inside a name, so the whole
		// match is masked (the safe side) and only the extension is kept.
		expect(maskPii("invoice-bob@corp.com-2026.pdf")).toBe("[EMAIL].pdf");
		expect(maskPii("holiday photo.png")).toBe("holiday photo.png");
	});

	it("masks nested values without touching numbers", () => {
		expect(
			maskPiiDeep({
				fileName: "scan-a@b.io.png",
				fileSize: 12,
				toolIds: ["x", "mail me@x.org"],
			}),
		).toEqual({
			fileName: "[EMAIL].png",
			fileSize: 12,
			toolIds: ["x", "mail [EMAIL]"],
		});
	});
});
