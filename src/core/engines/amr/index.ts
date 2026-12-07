import type { ParamValue } from "@/core/quality";
import { writeWav } from "../audio/wav";
import { decodeSilk, looksLikeSilk } from "../silk/parser";
import type { Engine } from "../types";
import { decodeAmrWithFfmpeg } from "./ffmpeg";
import { prepareAmrStream } from "./parser";
import type { AmrConversionOptions } from "./types";

export * from "./ffmpeg";
export * from "./parser";
export * from "./types";

/** The output rates the tool offers; the Silk decoder resamples to any of them. */
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 48000;

/**
 * WeChat and QQ save voice messages with an .amr extension, but the contents
 * are Silk v3 (`0x02 #!SILK_V3`), not AMR. They are decoded with the Silk
 * decoder and written out at the rate and channel layout the user chose.
 */
async function convertSilkVoiceNote(
	bytes: Uint8Array,
	options: Required<AmrConversionOptions>,
	onProgress: (ratio: number, phase: string) => void,
	onNotice?: (message: string) => void,
): Promise<ArrayBuffer> {
	onProgress(0.1, "DECODE_SILK");
	const sampleRate = Math.min(
		MAX_SAMPLE_RATE,
		Math.max(MIN_SAMPLE_RATE, Math.round(options.sampleRate)),
	);
	const decoded = await decodeSilk(bytes, sampleRate);

	onNotice?.(
		"This file is a WeChat or QQ voice message in Silk format, not AMR, so it was decoded with the Silk decoder.",
	);
	if (decoded.notice) onNotice?.(decoded.notice);

	onProgress(0.85, "SYNTHESIZE_WAV");
	const pcm = new Int16Array(
		decoded.pcm.buffer,
		decoded.pcm.byteOffset,
		decoded.pcm.byteLength >> 1,
	);
	const mono = Int32Array.from(pcm);
	const wav = writeWav({
		sampleRate,
		channels: options.stereo ? 2 : 1,
		bitsPerSample: 16,
		samples: options.stereo ? [mono, mono] : [mono],
	});
	onProgress(1, "COMPLETE");
	return wav;
}

/**
 * Adaptive Multi-Rate (.amr) to WAV.
 *
 * Genuine AMR-NB and AMR-WB (raw, headerless, or inside 3GP/MP4) is decoded
 * by ffmpeg's reference decoders; Silk voice notes saved as .amr by WeChat
 * and QQ are decoded by the Silk decoder and never need ffmpeg.
 */
export const amrToWavEngine: Engine = {
	id: "extract:amr-to-wav",

	async probe() {
		return true;
	},

	async run(
		input: ArrayBuffer,
		params: Record<string, ParamValue>,
		onProgress: (ratio: number, phase: string) => void,
		onNotice?: (message: string) => void,
	) {
		const sampleRate =
			typeof params.sampleRate === "number"
				? params.sampleRate
				: Number.parseInt(String(params.sampleRate ?? "8000"), 10) || 8000;

		const stereo = Boolean(params.stereo);

		const bytes = new Uint8Array(input);
		if (looksLikeSilk(bytes)) {
			return convertSilkVoiceNote(
				bytes,
				{ sampleRate, stereo },
				onProgress,
				onNotice,
			);
		}

		onProgress(0.01, "READ_HEADER");
		// Throws an InputError for anything that is not AMR, before the
		// decoder (and its download) is fetched.
		const prepared = prepareAmrStream(bytes);
		if (prepared.headerAdded) {
			onNotice?.(
				`This file is ${prepared.format} audio saved without its #!AMR header, as some recorders and chat apps do. The header was added so it could be decoded.`,
			);
		}
		const outputRate = Math.min(
			MAX_SAMPLE_RATE,
			Math.max(MIN_SAMPLE_RATE, Math.round(sampleRate)),
		);
		return decodeAmrWithFfmpeg(
			prepared,
			{ sampleRate: outputRate, stereo },
			onProgress,
		);
	},
};
