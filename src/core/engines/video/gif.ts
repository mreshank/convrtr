import { InputError } from "@/core/pipeline/input-error";
import type { ParamValue } from "@/core/quality";
import type { Engine } from "../types";

/**
 * Turns a section of a video into an animated GIF.
 *
 * This is the one tool in the video pack that cannot be honest about being
 * lossless, and it is worth being plain about why rather than burying it: GIF
 * holds at most 256 colours per frame, while the video it came from holds
 * millions. Every GIF is a heavy approximation. The interesting question is
 * therefore not whether quality is lost but how it is spent, which is what the
 * options here control.
 *
 * ## The palette decision
 *
 * The default builds one palette from pixels sampled across the whole clip and
 * uses it for every frame. The alternative — a fresh palette per frame — gives
 * each frame better colours in isolation but makes them disagree with each
 * other, so flat areas crawl and shimmer between frames in a way that is more
 * distracting than the colour error it fixes. It also costs a colour table per
 * frame. ffmpeg's `palettegen`/`paletteuse` pair works the same way for the
 * same reason, and per-frame remains available for clips where the subject
 * changes completely partway through.
 *
 * ## Why frame count is capped, and what happens at the cap
 *
 * Frames are held as decoded pixels until the palette is built, because a
 * palette sampled from the whole clip cannot be computed until the whole clip
 * has been seen. At 480px wide that is roughly 1MB per frame, so a long clip
 * at a high frame rate will exhaust memory.
 *
 * This used to refuse outright, telling the person to shorten the clip or
 * lower the frame rate. That was no use to someone who never saw those
 * controls: a dashcam recording chained in from an `.h264` file arrives with
 * the preset's 12 frames per second and no trim, and a three-minute drive
 * needs 2,592 frames. `planGifFrames` now fits the GIF to the budget instead
 * and says exactly what it did. See it for the order of resort.
 */

type Mediabunny = typeof import("mediabunny");

/**
 * A ceiling on decoded frames held at once.
 *
 * 300 frames at 480px wide is around 300MB of RGBA — high enough that no
 * reasonable GIF hits it (10 seconds at 15fps is 150) and low enough to stay
 * inside a phone's budget.
 */
export const MAX_FRAMES = 300;

/**
 * The memory the held frames may occupy: the 300MB the frame cap above was
 * sized for.
 *
 * The cap alone counted frames, not bytes, so it was only right at the 480px
 * width it was worked out for. The width control goes to 1920px, where 300
 * frames of 16:9 video are 2.4GB, and a portrait video is nearly twice the
 * height of a landscape one at any width. Scaling the frame count by frame
 * size keeps the budget the comment above promises.
 */
const FRAME_MEMORY_BUDGET = MAX_FRAMES * 1024 * 1024;

/**
 * The lowest frame rate the GIF is reduced to before frames are spread
 * across the clip instead. Below about 5 frames per second, real-time motion
 * stops reading as motion and becomes a slideshow.
 */
export const MIN_FPS = 5;

/** How many frames of `width` x `height` fit in the frame budget. */
export function gifFrameBudget(width: number, height: number): number {
	const bytesPerFrame = Math.max(1, width) * Math.max(1, height) * 4;
	return Math.min(MAX_FRAMES, Math.floor(FRAME_MEMORY_BUDGET / bytesPerFrame));
}

export type GifFramePlan = {
	/** Source timestamps to decode, in seconds, ascending. */
	timestamps: number[];
	/** How long each frame shows, in hundredths of a second: GIF's own unit. */
	delayCentiseconds: number;
	/**
	 * `as-requested`: the frame rate asked for fits.
	 * `lowered-fps`: a lower frame rate, still in real time.
	 * `time-lapse`: frames spread evenly across the clip, played faster than
	 * real time.
	 */
	mode: "as-requested" | "lowered-fps" | "time-lapse";
	/** Set whenever the result is not exactly what was asked for. */
	notice?: string;
};

/** "7.5s", "45s", "3m 36s", "1h 2m". */
export function formatClipLength(seconds: number): string {
	if (seconds < 10) return `${formatNumber(seconds, 1)}s`;
	const total = Math.round(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const secs = total % 60;
	const parts: string[] = [];
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0) parts.push(`${minutes}m`);
	if (secs > 0 || parts.length === 0) parts.push(`${secs}s`);
	return parts.join(" ");
}

/** A number to at most `digits` decimals, without trailing zeros. */
function formatNumber(value: number, digits: number): string {
	return String(Number(value.toFixed(digits)));
}

/**
 * Chooses which moments of the video become GIF frames, keeping within
 * `maxFrames`.
 *
 * In order of resort:
 *
 * 1. The frame rate asked for, if it fits.
 * 2. A lower frame rate, down to `MIN_FPS`, still sampled and played in real
 *    time. The delay is chosen in whole hundredths of a second, so the rate
 *    is one GIF can store exactly and the GIF runs at true speed.
 * 3. Frames spread evenly across the whole clip (or the whole selected
 *    section), played at `MIN_FPS`: a time-lapse.
 *
 * The alternative to 3 was to keep real-time motion and cut the GIF to the
 * first N seconds. Time-lapse wins because nobody asked for a cut. With no
 * trim set, the person asked for the whole clip, and a GIF of only its first
 * minute loses most of it, and the moment that mattered in a dashcam
 * recording is as likely to be in minute three as in minute one. Every part of the
 * clip stays represented, the loop stays a sensible length, and someone who
 * does want real-time motion is told how short to trim it. Playing the spread
 * frames at their true, sub-5fps spacing was rejected too: a long clip would
 * become a slideshow lasting as long as the video, with each frame on screen
 * for seconds.
 *
 * An explicit frame rate or trim is treated the same way: the selection is
 * never moved or shortened, only sampled more sparsely, and the notice says
 * what changed. A frame rate already below `MIN_FPS` is its own floor.
 */
export function planGifFrames(input: {
	start: number;
	end: number;
	fps: number;
	maxFrames: number;
	/** Whether a trim was set, which only changes the wording of the notice. */
	rangeSelected: boolean;
	/** For the notice, when the width is what shrank the budget. */
	width: number;
	minFps?: number;
}): GifFramePlan {
	const { start, fps, rangeSelected, width } = input;
	const maxFrames = Math.max(1, Math.floor(input.maxFrames));
	const span = Math.max(0, input.end - start);
	const requested = Math.max(1, Math.floor(span * fps));

	if (requested <= maxFrames) {
		// GIF stores frame delays in hundredths of a second, so most frame
		// rates cannot be represented exactly. Saying so beats letting
		// someone wonder why their 15fps GIF runs slightly slow.
		const delayCentiseconds = Math.max(2, Math.round(100 / fps));
		const effectiveFps = 100 / delayCentiseconds;
		return {
			timestamps: Array.from(
				{ length: requested },
				(_, index) => start + index / fps,
			),
			delayCentiseconds,
			mode: "as-requested",
			notice:
				Math.abs(effectiveFps - fps) > 0.5
					? `GIF stores frame delays in hundredths of a second, so ${fps} frames per second becomes ${effectiveFps.toFixed(1)}. The animation is the closest GIF can represent.`
					: undefined,
		};
	}

	const subject = rangeSelected ? "The selected section" : "The clip";
	const limit =
		maxFrames < MAX_FRAMES
			? `at ${width}px wide only ${maxFrames} fit in memory`
			: `${MAX_FRAMES} is the most that fit in memory`;
	const opening = `${subject} is ${formatClipLength(span)} long. At ${formatNumber(fps, 1)} frames per second that would be ${requested} frames, and ${limit}`;

	const floorFps = Math.min(input.minFps ?? MIN_FPS, fps);
	const floorDelay = Math.max(2, Math.round(100 / floorFps));
	// The shortest whole-centisecond delay at which the span fits. Frames are
	// counted the way `requested` counts them, floor(span / interval), so the
	// last frame may cover a fraction of an interval at the end; that keeps a
	// 60.03s clip at 5 frames per second rather than tipping it into a
	// time-lapse over 30 milliseconds.
	const fitDelay = Math.max(2, Math.floor((100 * span) / (maxFrames + 1)) + 1);

	if (fitDelay <= floorDelay) {
		const count = Math.max(
			1,
			Math.min(maxFrames, Math.floor((100 * span) / fitDelay)),
		);
		return {
			timestamps: Array.from(
				{ length: count },
				(_, index) => start + (index * fitDelay) / 100,
			),
			delayCentiseconds: fitDelay,
			mode: "lowered-fps",
			notice: `${opening}, so the GIF uses ${count} frames at ${formatNumber(100 / fitDelay, 1)} frames per second. It plays at real speed, only less smoothly.`,
		};
	}

	const step = span / maxFrames;
	const floorRate = formatNumber(100 / floorDelay, 1);
	const atFloor = Math.floor((100 * span) / floorDelay);
	const speedup = (step * 100) / floorDelay;
	const realTimeLimit = (maxFrames * floorDelay) / 100;
	const across = rangeSelected ? "the selected section" : "the whole clip";
	const trimAdvice = rangeSelected
		? `shorten the selection to ${formatClipLength(realTimeLimit)} or less`
		: `trim the clip to ${formatClipLength(realTimeLimit)} or less`;
	// Only worth saying when the floor is below what was asked for; a rate
	// already at or under it is the floor.
	const floorTried =
		floorFps < fps
			? `. Even ${floorRate} frames per second would need ${atFloor} frames, so`
			: ", so";
	return {
		timestamps: Array.from(
			{ length: maxFrames },
			(_, index) => start + index * step,
		),
		delayCentiseconds: floorDelay,
		mode: "time-lapse",
		notice: `${opening}${floorTried} the GIF uses ${maxFrames} frames taken evenly across ${across}, one every ${formatNumber(step, step < 1 ? 2 : 1)}s, and plays them at ${floorRate} frames per second, about ${formatNumber(speedup, 1)} times real speed. To keep real-time motion, ${trimAdvice}.`,
	};
}

function clampNumber(
	value: ParamValue | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

export function createGifEngine(container: string): Engine {
	return {
		id: `gif:${container}`,

		async probe() {
			return (
				typeof VideoDecoder !== "undefined" &&
				typeof OffscreenCanvas !== "undefined"
			);
		},

		async run(
			input: ArrayBuffer,
			params: Record<string, ParamValue>,
			onProgress: (ratio: number, phase: string) => void,
			onNotice?: (message: string) => void,
		) {
			const lib: Mediabunny = await import("mediabunny");
			onProgress(0.02, "DEMUX");

			const source = new lib.Input({
				source: new lib.BufferSource(input),
				formats: lib.ALL_FORMATS,
			});
			const track = await source.getPrimaryVideoTrack();
			if (!track) {
				// The file is the problem, not the engine: an audio-only MP4, or
				// something else wearing the extension.
				throw new InputError(
					"UNSUPPORTED_INPUT",
					"This file has no video track, so there is nothing to animate.",
				);
			}

			const duration = await source.computeDuration();
			const start = clampNumber(params.start, 0, 0, Math.max(0, duration));
			const rawEnd = clampNumber(params.end, duration, 0, duration);
			const end = rawEnd > start ? rawEnd : duration;
			const fps = clampNumber(params.fps, 12, 1, 50);
			const width = Math.round(clampNumber(params.width, 480, 64, 1920));
			const maxColors = clampNumber(params.colors, 256, 2, 256);
			const perFramePalette = params.perFramePalette === true;

			// The height CanvasSink will produce: it keeps the display aspect
			// ratio when only a width is given. Square is assumed if the track
			// does not report its size.
			const [displayWidth, displayHeight] = await Promise.all([
				track.getDisplayWidth(),
				track.getDisplayHeight(),
			]);
			const height =
				displayWidth > 0 && displayHeight > 0
					? Math.max(1, Math.round((width * displayHeight) / displayWidth))
					: width;
			const maxFrames = gifFrameBudget(width, height);
			if (maxFrames < 1) {
				throw new Error(
					`At ${width}px wide one frame of this video is ${width}x${height} pixels, more than fits in memory. Choose a smaller width.`,
				);
			}

			const plan = planGifFrames({
				start,
				end,
				fps,
				maxFrames,
				rangeSelected: start > 0 || end < duration,
				width,
			});
			if (plan.notice) onNotice?.(plan.notice);
			const { timestamps, delayCentiseconds } = plan;

			// CanvasSink scales while decoding, so frames are never held at full
			// resolution only to be shrunk afterwards.
			const sink = new lib.CanvasSink(track, { width, poolSize: 0 });

			// `canvasesAtTimestamps` rather than one `getCanvas` per frame:
			// mediabunny documents it as decoding each packet at most once for
			// sorted timestamps, which matters most for frames spread across a
			// long clip.
			const frames: { data: Uint8ClampedArray; w: number; h: number }[] = [];
			let i = 0;
			for await (const result of sink.canvasesAtTimestamps(timestamps)) {
				i += 1;
				onProgress(0.05 + (i / timestamps.length) * 0.55, "DECODE");
				// Null only for a timestamp before the track's first frame.
				if (!result) continue;
				const context = result.canvas.getContext("2d");
				if (!context) {
					throw new Error(
						"This browser would not provide a 2D drawing context, so the frames cannot be read out.",
					);
				}
				const pixels = (
					context as OffscreenCanvasRenderingContext2D
				).getImageData(0, 0, result.canvas.width, result.canvas.height);
				frames.push({
					data: pixels.data,
					w: result.canvas.width,
					h: result.canvas.height,
				});
			}

			if (frames.length === 0) {
				throw new Error(
					"No frames were found in that part of the video. Try a different section.",
				);
			}

			onProgress(0.65, "ENCODE");
			const { GIFEncoder, quantize, applyPalette } = await import("gifenc");
			const encoder = GIFEncoder();

			// One palette for the whole clip, built from pixels sampled evenly
			// across it so a late scene is represented as well as an early one.
			let globalPalette: number[][] | null = null;
			if (!perFramePalette) {
				const sampleCount = Math.min(frames.length, 12);
				const stride = Math.max(1, Math.floor(frames.length / sampleCount));
				const chosen: (typeof frames)[number][] = [];
				for (let i = 0; i < frames.length; i += stride) {
					const frame = frames[i];
					if (frame) chosen.push(frame);
				}

				// Copied into one buffer rather than spread into an array.
				// `push(...frame.data)` passes every pixel as a separate argument,
				// which is half a million arguments for a single 480px frame and
				// overflows the stack — it failed on the first real file, with
				// "Maximum call stack size exceeded" and no hint of where.
				const total = chosen.reduce((sum, frame) => sum + frame.data.length, 0);
				const sampled = new Uint8Array(total);
				let offset = 0;
				for (const frame of chosen) {
					sampled.set(frame.data, offset);
					offset += frame.data.length;
				}
				globalPalette = quantize(sampled, maxColors);
			}

			for (const [index, frame] of frames.entries()) {
				const palette =
					globalPalette ?? quantize(new Uint8Array(frame.data), maxColors);
				const indexed = applyPalette(new Uint8Array(frame.data), palette);
				encoder.writeFrame(indexed, frame.w, frame.h, {
					// The first frame's palette becomes the file's global colour
					// table, so with a shared palette later frames need none of
					// their own — which is most of the size saving.
					palette: globalPalette && index > 0 ? undefined : palette,
					delay: delayCentiseconds * 10,
					repeat: 0,
				});
				onProgress(0.65 + (index / frames.length) * 0.33, "ENCODE");
			}

			encoder.finish();
			const bytes = encoder.bytes();
			onProgress(1, "ENCODE");
			// A fresh ArrayBuffer: the encoder's view may sit inside a larger
			// pooled buffer, and handing that across would carry the whole thing.
			return bytes.slice().buffer as ArrayBuffer;
		},
	};
}
