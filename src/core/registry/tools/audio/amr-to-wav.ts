import type { Tool } from "../../types";

export const amrToWav: Tool = {
	id: "audio/amr-to-wav",
	slug: "amr-to-wav",
	category: "audio",
	kind: "convert",
	accept: {
		mime: [
			"audio/amr",
			"audio/amr-wb",
			"audio/3gpp",
			"application/octet-stream",
		],
		ext: ["amr"],
	},
	output: { ext: "wav", mime: "audio/wav" },
	engines: ["extract:amr-to-wav"],
	// No browser can decode AMR, so genuine AMR goes through ffmpeg.wasm's
	// reference decoders and the UI asks before that download. WeChat/QQ
	// Silk voice notes saved as .amr are decoded without it.
	heavyDownloadMb: 31,
	quality: {
		losslessAvailable: true,
		defaultPreset: "voice",
		presets: [
			{
				id: "voice",
				label: "Standard 8kHz Speech WAV",
				explanation:
					"Decodes the speech into 8kHz 16-bit mono WAV, the rate AMR-NB is recorded at. AMR-WB voice is resampled to 8kHz.",
				params: { sampleRate: 8000, stereo: false },
			},
			{
				id: "enhanced",
				label: "Resampled 44.1kHz Stereo WAV",
				explanation:
					"Decodes the speech and resamples it to 44.1kHz with the voice copied to both channels, for editors that expect CD-rate stereo. It adds no detail the recording did not have.",
				params: { sampleRate: 44100, stereo: true },
			},
		],
		advanced: [
			{
				control: "stepper",
				key: "sampleRate",
				label: "Output Sample Rate (Hz)",
				group: "Output",
				min: 8000,
				max: 48000,
				step: 1000,
				default: 8000,
			},
			{
				control: "toggle",
				key: "stereo",
				label: "Stereo Channel Duplication",
				group: "Mixer",
				default: false,
			},
		],
	},
	seo: {
		title:
			"AMR to WAV — Convert Adaptive Multi-Rate (.amr) to WAV Online | convrtr",
		h1: "Convert Adaptive Multi-Rate (.amr) to WAV",
		intent:
			"Convert phone voice recordings and MMS audio (.amr) to WAV in your browser. AMR is decoded with ffmpeg's reference AMR decoders, downloaded once to your device; the recording itself is never uploaded.",
		faq: [
			{
				q: "What is an AMR (.amr) audio file?",
				a: "AMR (Adaptive Multi-Rate audio codec) is an international 3GPP speech standard widely used in 2G/3G/4G cellular telephony, MMS text attachments, mobile voice memos, and legacy VoIP streams. It adapts between eight distinct bitrates ranging from 4.75 kbps to 12.2 kbps to preserve speech intelligibility under varying network conditions.",
			},
			{
				q: "Can convrtr convert both AMR-NB and AMR-WB?",
				a: "Yes. convrtr reads the #!AMR (narrowband, 8kHz) or #!AMR-WB (wideband, 16kHz) header, accepts streams saved without it, and also reads AMR inside 3GP and MP4 recordings. The audio is decoded with ffmpeg's AMR-NB and AMR-WB decoders, implementations of the 3GPP reference algorithms.",
			},
			{
				q: "Can it convert WeChat voice messages saved as .amr?",
				a: "Yes. WeChat and QQ save voice messages with an .amr extension, but the audio inside is Silk v3 rather than AMR. convrtr detects the Silk header and decodes those files with its Silk decoder instead of rejecting them.",
			},
			{
				q: "Are my personal voicemails and voice recordings private?",
				a: "Yes. Decoding runs on your device. The first AMR conversion downloads the ffmpeg decoder (about 31MB) from convrtr, after asking you; the recording is never sent anywhere.",
			},
		],
		related: [
			"audio/silk-to-wav",
			"audio/ulaw-to-wav",
			"audio/vox-to-wav",
			"audio/wav-to-mp3",
		],
	},
};
