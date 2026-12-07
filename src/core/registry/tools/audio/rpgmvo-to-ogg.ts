import type { Tool } from "../../types";

export const rpgmvoToOgg: Tool = {
	id: "audio/rpgmvo-to-ogg",
	slug: "rpgmvo-to-ogg",
	category: "audio",
	kind: "extract",
	accept: {
		mime: ["application/octet-stream", "audio/ogg"],
		ext: ["rpgmvo"],
	},
	output: { ext: "ogg", mime: "audio/ogg" },
	engines: ["extract:rpgmvo-to-ogg"],
	quality: {
		losslessAvailable: true,
		defaultPreset: "lossless",
		presets: [
			{
				id: "lossless",
				label: "Lossless",
				explanation:
					"Restores the 16 obfuscated header bytes from the Ogg page structure and checks them against the page checksum, so no project key is needed. Output is bit-identical to the original unencrypted OGG Vorbis audio track.",
				params: {},
			},
		],
		advanced: [],
	},
	seo: {
		title: "RPGMVO to OGG — Decrypt RPG Maker Audio & BGM | convrtr",
		h1: "Decrypt RPG Maker .rpgmvo to OGG Audio",
		intent:
			"Decrypt encrypted .rpgmvo background music (BGM) and sound effects from RPG Maker MV and MZ games back to standard OGG audio. 100% private in-browser decryption with zero uploads.",
		faq: [
			{
				q: "Do I need the game's encryption key for .rpgmvo audio?",
				a: "No. RPG Maker only scrambles the first 16 bytes of each OGG file, and every Ogg stream starts with the same fixed fields plus a serial number that is repeated unscrambled later in the file. convrtr rebuilds those bytes and verifies them against the page checksum, so the key from data/System.json is not needed.",
			},
			{
				q: "Does this affect sound quality?",
				a: "No. Decryption is a purely mathematical reversal of the XOR operation. The resulting OGG audio stream is bit-for-bit identical to the composer's master recording.",
			},
			{
				q: "Are my audio files uploaded anywhere?",
				a: "No. The entire decryption process takes place in your local browser runtime. Your game files never leave your device.",
			},
		],
		related: ["image/rpgmvp-to-png"],
	},
};
