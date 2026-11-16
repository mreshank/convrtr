import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeLaunchedFiles } from "../launch-queue";

type Consumer = (params: { files?: { getFile(): Promise<File> }[] }) => void;

function installLaunchQueue(): { deliver: Consumer } {
	let consumer: Consumer = () => {};
	Object.defineProperty(window, "launchQueue", {
		configurable: true,
		value: {
			setConsumer(next: Consumer) {
				consumer = next;
			},
		},
	});
	return { deliver: (params) => consumer(params) };
}

afterEach(() => {
	Reflect.deleteProperty(window, "launchQueue");
});

describe("consumeLaunchedFiles", () => {
	it("does nothing where the browser has no launch queue", () => {
		const onFiles = vi.fn();
		expect(() => consumeLaunchedFiles(onFiles)).not.toThrow();
		expect(onFiles).not.toHaveBeenCalled();
	});

	it("hands the opened files to the converter", async () => {
		const queue = installLaunchQueue();
		const onFiles = vi.fn();
		consumeLaunchedFiles(onFiles);
		const photo = new File(["x"], "photo.heic");
		const clip = new File(["y"], "clip.mp4");
		queue.deliver({
			files: [{ getFile: async () => photo }, { getFile: async () => clip }],
		});
		await vi.waitFor(() => expect(onFiles).toHaveBeenCalledTimes(1));
		expect(onFiles).toHaveBeenCalledWith([photo, clip]);
	});

	it("keeps the readable files when one handle fails", async () => {
		const queue = installLaunchQueue();
		const onFiles = vi.fn();
		consumeLaunchedFiles(onFiles);
		const ok = new File(["x"], "ok.png");
		queue.deliver({
			files: [
				{ getFile: async () => Promise.reject(new Error("gone")) },
				{ getFile: async () => ok },
			],
		});
		await vi.waitFor(() => expect(onFiles).toHaveBeenCalledWith([ok]));
	});

	it("ignores a launch that carries no files", async () => {
		const queue = installLaunchQueue();
		const onFiles = vi.fn();
		consumeLaunchedFiles(onFiles);
		queue.deliver({});
		queue.deliver({ files: [] });
		await Promise.resolve();
		expect(onFiles).not.toHaveBeenCalled();
	});
});
