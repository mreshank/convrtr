/**
 * Pattern-based masking of personal, payment and identity data in free
 * text bound for the maintainer inbox (automatic failure reports).
 *
 * Masked: email addresses, payment card numbers (Luhn-checked), US SSNs,
 * IBANs, phone numbers written with separators or a leading +, IPv4/IPv6
 * addresses, the account name inside home-directory paths, and secrets in
 * URL query strings (token/key/password/... parameters).
 *
 * Left intact on purpose: file names, extensions, sizes, tool ids, error
 * codes and browser details; they are what make a failure reproducible.
 * Pattern matching cannot recognise a bare personal name or free-form
 * health detail, so text that might carry those should not be added to
 * reports.
 */

const EMAIL =
	/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g;
/** 13-19 digits, optionally grouped by single spaces or dashes. */
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;
/** Separators required so sizes, timestamps and ids are not mistaken for phones. */
const PHONE =
	/(?<![\w.])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]\d{3,5}(?![\w.])/g;
/** Not preceded by "/" or a word character, so "Chrome/120.0.0.0" survives. */
const IPV4 =
	/(?<![\w/.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])/g;
const IPV6 = /(?<![\w:])(?:[A-Fa-f0-9]{1,4}:){4,7}[A-Fa-f0-9]{1,4}(?![\w:])/g;
const HOME_PATHS: Array<[RegExp, string]> = [
	[/(\/Users\/)[^/\s]+/g, "$1[USER]"],
	[/(\/home\/)[^/\s]+/g, "$1[USER]"],
	[/([A-Za-z]:\\\\?Users\\\\?)[^\\\s]+/g, "$1[USER]"],
];
const SECRET_QUERY =
	/([?&](?:token|access_token|auth|key|api_key|apikey|password|pass|pwd|secret|session|sig|signature|code)=)[^&#\s]+/gi;

/**
 * An address glued to a file name ("scan-a@b.io.png") is ambiguous: the
 * match runs to the end of the name. Masking too much is the safe side, but
 * a trailing file extension is worth keeping for triage.
 */
const TRAILING_FILE_EXT =
	/\.(pdf|png|jpe?g|webp|heic|heif|gif|avif|tiff?|bmp|svg|ico|mp4|mov|mkv|webm|avi|mp3|wav|flac|ogg|opus|m4a|aac|docx?|xlsx?|pptx?|odt|ods|rtf|txt|csv|tsv|json|xml|zip|rar|7z|tar|gz|epub|srt|vtt|scc)$/i;

function luhnValid(digits: string): boolean {
	let sum = 0;
	let double = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let d = digits.charCodeAt(i) - 48;
		if (double) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
		double = !double;
	}
	return sum % 10 === 0;
}

export function maskPii(text: string): string {
	if (!text) return text;
	let out = text;
	for (const [pattern, replacement] of HOME_PATHS) {
		out = out.replace(pattern, replacement);
	}
	out = out.replace(SECRET_QUERY, "$1[SECRET]");
	out = out.replace(EMAIL, (match) => {
		const ext = match.match(TRAILING_FILE_EXT);
		return ext ? `[EMAIL]${ext[0]}` : "[EMAIL]";
	});
	out = out.replace(IBAN, "[IBAN]");
	out = out.replace(SSN, "[SSN]");
	out = out.replace(CARD_CANDIDATE, (match) => {
		const digits = match.replace(/[ -]/g, "");
		// Major card networks start with 3-6; this keeps 13-digit epoch
		// timestamps (which start with 1) out of the Luhn coin-flip.
		return /^[3-6]/.test(digits) && luhnValid(digits) ? "[CARD]" : match;
	});
	out = out.replace(PHONE, (match) =>
		match.replace(/\D/g, "").length >= 9 ? "[PHONE]" : match,
	);
	out = out.replace(IPV4, "[IP]");
	out = out.replace(IPV6, "[IP]");
	return out;
}

/** Masks every string value in a flat or nested object, leaving others. */
export function maskPiiDeep<T>(value: T): T {
	if (typeof value === "string") return maskPii(value) as T;
	if (Array.isArray(value)) return value.map((v) => maskPiiDeep(v)) as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = maskPiiDeep(v);
		}
		return out as T;
	}
	return value;
}
