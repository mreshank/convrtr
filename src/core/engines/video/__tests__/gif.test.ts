import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorCodeOf } from "@/core/pipeline/input-error";
import {
	createGifEngine,
	formatClipLength,
	gifFrameBudget,
	MAX_FRAMES,
	planGifFrames,
} from "../gif";

const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * The production failure: dashcam MP4s chained from `.h264`, so the preset's
 * 12 frames per second and no trim. The reported clip needed 2592 frames,
 * which is 216 seconds.
 */
const DASHCAM = { start: 0, end: 216, fps: 12, width: 480 };

describe("gifFrameBudget", () => {
	it("keeps the 300-frame cap at the 480px width it was sized for", () => {
		expect(gifFrameBudget(480, 270)).toBe(MAX_FRAMES);
	});

	it("holds fewer frames when each frame is bigger, so the bytes stay bounded", () => {
		// Portrait 9:16 at 480px wide.
		expect(gifFrameBudget(480, 853)).toBe(192);
		// 16:9 at the width control's 1920px maximum. The old frame-only cap
		// allowed 300 of these, about 2.4GB.
		expect(gifFrameBudget(1920, 1080)).toBe(37);
	});
});

describe("planGifFrames", () => {
	it("uses the frame rate asked for when it fits, with no notice", () => {
		const plan = planGifFrames({
			start: 0,
			end: 10,
			fps: 12,
			maxFrames: 300,
			rangeSelected: false,
			width: 480,
		});
		expect(plan.mode).toBe("as-requested");
		expect(plan.timestamps).toHaveLength(120);
		expect(plan.delayCentiseconds).toBe(8);
		expect(plan.notice).toBeUndefined();
	});

	it("still explains a frame rate GIF cannot store exactly", () => {
		const plan = planGifFrames({
			start: 0,
			end: 4,
			fps: 15,
			maxFrames: 300,
			rangeSelected: false,
			width: 480,
		});
		expect(plan.notice).toContain("15 frames per second becomes 14.3");
	});

	it("fits the production dashcam clip as a time-lapse instead of refusing", () => {
		const plan = planGifFrames({
			...DASHCAM,
			maxFrames: 300,
			rangeSelected: false,
		});

		expect(plan.mode).toBe("time-lapse");
		expect(plan.timestamps).toHaveLength(300);
		// Spread across the whole clip, evenly, starting at the start.
		expect(plan.timestamps[0]).toBe(0);
		expect(plan.timestamps[1]).toBeCloseTo(0.72, 10);
		expect(plan.timestamps.at(-1)).toBeCloseTo(216 - 0.72, 10);
		// Played at the 5fps floor: 20 hundredths of a second per frame.
		expect(plan.delayCentiseconds).toBe(20);
		expect(plan.notice).toBe(
			"The clip is 3m 36s long. At 12 frames per second that would be 2592 frames, and 300 is the most that fit in memory. Even 5 frames per second would need 1080 frames, so the GIF uses 300 frames taken evenly across the whole clip, one every 0.72s, and plays them at 5 frames per second, about 3.6 times real speed. To keep real-time motion, trim the clip to 1m or less.",
		);
	});

	it("lowers the frame rate first, keeping real time, when that is enough", () => {
		const plan = planGifFrames({
			start: 0,
			end: 40,
			fps: 12,
			maxFrames: 300,
			rangeSelected: false,
			width: 480,
		});
		expect(plan.mode).toBe("lowered-fps");
		// 14 hundredths of a second per frame, sampled at the same interval,
		// so the GIF runs at true speed.
		expect(plan.delayCentiseconds).toBe(14);
		expect(plan.timestamps).toHaveLength(285);
		expect(plan.timestamps[1]).toBeCloseTo(0.14, 10);
		expect(plan.notice).toBe(
			"The clip is 40s long. At 12 frames per second that would be 480 frames, and 300 is the most that fit in memory, so the GIF uses 285 frames at 7.1 frames per second. It plays at real speed, only less smoothly.",
		);
	});

	it("does not tip into a time-lapse over a fraction of a frame", () => {
		const plan = planGifFrames({
			start: 0,
			end: 60.03,
			fps: 12,
			maxFrames: 300,
			rangeSelected: false,
			width: 480,
		});
		expect(plan.mode).toBe("lowered-fps");
		expect(plan.delayCentiseconds).toBe(20);
		expect(plan.timestamps).toHaveLength(300);
	});

	it("keeps an explicit trim, sampling only inside it, and says so", () => {
		const plan = planGifFrames({
			start: 30,
			end: 150,
			fps: 12,
			maxFrames: 300,
			rangeSelected: true,
			width: 480,
		});
		expect(plan.mode).toBe("time-lapse");
		expect(Math.min(...plan.timestamps)).toBe(30);
		expect(Math.max(...plan.timestamps)).toBeLessThan(150);
		expect(plan.notice).toContain("The selected section is 2m long.");
		expect(plan.notice).toContain("evenly across the selected section");
		expect(plan.notice).toContain("shorten the selection to 1m or less");
	});

	it("treats an explicit frame rate below the floor as its own floor", () => {
		const plan = planGifFrames({
			start: 0,
			end: 600,
			fps: 2,
			maxFrames: 300,
			rangeSelected: false,
			width: 480,
		});
		expect(plan.mode).toBe("time-lapse");
		expect(plan.delayCentiseconds).toBe(50);
		expect(plan.notice).not.toContain("Even");
		expect(plan.notice).toContain("about 4 times real speed");
	});

	it("names the width when the width is what shrank the budget", () => {
		const plan = planGifFrames({
			start: 0,
			end: 10,
			fps: 12,
			maxFrames: gifFrameBudget(1920, 1080),
			rangeSelected: false,
			width: 1920,
		});
		expect(plan.timestamps.length).toBeLessThanOrEqual(37);
		expect(plan.notice).toContain("at 1920px wide only 37 fit in memory");
	});

	it("never plans more frames than the budget, whatever it is asked for", () => {
		for (const end of [0.5, 7, 59.99, 60, 61, 125.4, 216, 3600, 7200]) {
			for (const fps of [1, 2, 5, 8, 12, 15, 24, 50]) {
				for (const maxFrames of [1, 37, 192, 300]) {
					const plan = planGifFrames({
						start: 0,
						end,
						fps,
						maxFrames,
						rangeSelected: false,
						width: 480,
					});
					expect(plan.timestamps.length).toBeGreaterThan(0);
					expect(plan.timestamps.length).toBeLessThanOrEqual(maxFrames);
					expect(plan.delayCentiseconds).toBeGreaterThanOrEqual(2);
					const sorted = [...plan.timestamps].sort((a, b) => a - b);
					expect(plan.timestamps).toEqual(sorted);
					if (plan.notice) expect(plan.notice).not.toMatch(EMOJI);
				}
			}
		}
	});
});

describe("formatClipLength", () => {
	it("reads the way a person would say it", () => {
		expect(formatClipLength(7.5)).toBe("7.5s");
		expect(formatClipLength(45)).toBe("45s");
		expect(formatClipLength(60)).toBe("1m");
		expect(formatClipLength(216)).toBe("3m 36s");
		expect(formatClipLength(3720)).toBe("1h 2m");
	});
});

/**
 * The engine itself, with mediabunny standing in for WebCodecs (which
 * happy-dom does not have) and the real gifenc encoding the result.
 */
const media = vi.hoisted(() => ({
	duration: 216,
	hasVideo: true,
	displayWidth: 1920,
	displayHeight: 1080,
	requested: [] as number[],
}));

vi.mock("mediabunny", () => {
	const pixels = new Uint8ClampedArray(4 * 2 * 4);
	const canvas = {
		width: 4,
		height: 2,
		getContext: () => ({
			getImageData: () => ({ data: pixels.slice() }),
		}),
	};
	const track = {
		getDisplayWidth: async () => media.displayWidth,
		getDisplayHeight: async () => media.displayHeight,
	};
	return {
		ALL_FORMATS: [],
		BufferSource: class {},
		Input: class {
			async getPrimaryVideoTrack() {
				return media.hasVideo ? track : null;
			}
			async computeDuration() {
				return media.duration;
			}
		},
		CanvasSink: class {
			async *canvasesAtTimestamps(timestamps: Iterable<number>) {
				for (const timestamp of timestamps) {
					media.requested.push(timestamp);
					yield { canvas, timestamp, duration: 1 / 30 };
				}
			}
		},
	};
});

describe("createGifEngine", () => {
	beforeEach(() => {
		media.duration = 216;
		media.hasVideo = true;
		media.requested.length = 0;
	});

	it("turns the production dashcam clip into a GIF and says how", async () => {
		const notices: string[] = [];
		const output = await createGifEngine("mp4").run(
			new ArrayBuffer(8),
			// The Balanced preset, with the untouched timerange control.
			{
				width: 480,
				fps: 12,
				colors: 256,
				perFramePalette: false,
				start: 0,
				end: 0,
			},
			() => {},
			(message) => notices.push(message),
		);

		expect(new TextDecoder().decode(new Uint8Array(output, 0, 6))).toBe(
			"GIF89a",
		);
		expect(media.requested).toHaveLength(300);
		expect(media.requested.at(-1)).toBeCloseTo(216 - 0.72, 10);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("The clip is 3m 36s long.");
		expect(notices[0]).toContain(
			"300 frames taken evenly across the whole clip",
		);
	});

	it("reports a file without a video track as the input's fault", async () => {
		media.hasVideo = false;
		const error = await createGifEngine("mp4")
			.run(new ArrayBuffer(8), {}, () => {})
			.catch((caught: unknown) => caught);
		expect(errorCodeOf(error)).toBe("UNSUPPORTED_INPUT");
	});
});
