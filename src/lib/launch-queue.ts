/**
 * Files opened through the installed app ("Open with convrtr").
 *
 * The web app manifest's `file_handlers` registers /convert as a handler for
 * images, audio, video and PDF. The browser then opens /convert and delivers
 * the chosen files through `window.launchQueue`, never through the URL, so
 * the page has to ask for them. Without a consumer the OS "Open with" menu
 * lands on an empty converter.
 *
 * Supported in Chromium desktop PWAs; a silent no-op everywhere else.
 */

type LaunchParams = { files?: ReadonlyArray<{ getFile(): Promise<File> }> };
type LaunchQueue = {
	setConsumer(consumer: (params: LaunchParams) => void): void;
};

export function consumeLaunchedFiles(onFiles: (files: File[]) => void): void {
	if (typeof window === "undefined") return;
	const queue = (window as unknown as { launchQueue?: LaunchQueue })
		.launchQueue;
	if (!queue || typeof queue.setConsumer !== "function") return;

	queue.setConsumer((params) => {
		const handles = params?.files ?? [];
		if (handles.length === 0) return;
		void Promise.allSettled(handles.map((handle) => handle.getFile())).then(
			(results) => {
				const files = results.flatMap((result) =>
					result.status === "fulfilled" ? [result.value] : [],
				);
				if (files.length > 0) onFiles(files);
			},
		);
	});
}
