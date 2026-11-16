"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
	flushPendingSubmissions,
	getVisiblePendingCount,
	PENDING_QUEUE_EVENT,
} from "@/lib/form-dispatch";
import { useNetworkStatus } from "@/lib/useNetworkStatus";

const QUEUE_STORAGE_KEY = "convrtr_pending_submissions";

function describeFlush(flushedCount: number, failedCount: number): string {
	if (failedCount === 0) {
		return `DELIVERED ${flushedCount} ITEM(S) TO MAINTAINER`;
	}
	if (flushedCount === 0) {
		return `DELIVERY FAILED // ${failedCount} ITEM(S) STILL SAVED, RETRYING LATER`;
	}
	return `DELIVERED ${flushedCount} // ${failedCount} STILL SAVED, RETRYING LATER`;
}

export function NetworkStatusBanner() {
	const { isOnline, hasChecked } = useNetworkStatus();
	const [pendingCount, setPendingCount] = useState<number>(0);
	const [isFlushing, setIsFlushing] = useState<boolean>(false);
	const [flushMessage, setFlushMessage] = useState<string | null>(null);
	const messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const showMessage = useCallback((text: string) => {
		setFlushMessage(text);
		if (messageTimer.current) clearTimeout(messageTimer.current);
		messageTimer.current = setTimeout(() => setFlushMessage(null), 5000);
	}, []);

	/**
	 * Retries everything queued, including silent automatic tickets the
	 * visitor never sees. `announce` controls whether the result is shown:
	 * background retries only speak up when a visible item was involved.
	 */
	const flush = useCallback(
		async (announce: boolean) => {
			const visibleBefore = getVisiblePendingCount();
			setIsFlushing(true);
			try {
				const { flushedCount, failedCount, busy } =
					await flushPendingSubmissions();
				const visibleAfter = getVisiblePendingCount();
				setPendingCount(visibleAfter);
				if (busy) {
					// Another tab is delivering these right now; its writes reach
					// this tab through the `storage` event. Nothing failed.
					if (announce) showMessage("ANOTHER TAB IS SENDING SAVED ITEMS");
				} else if (visibleBefore > 0) {
					showMessage(
						describeFlush(
							Math.max(0, visibleBefore - visibleAfter),
							visibleAfter,
						),
					);
				} else if (announce) {
					showMessage(describeFlush(flushedCount, failedCount));
				}
			} catch {
				if (announce) showMessage("DELIVERY RETRY FAILED // ITEMS STILL SAVED");
			} finally {
				setIsFlushing(false);
			}
		},
		[showMessage],
	);

	// Keep the count live and retry automatically: on load, on reconnect,
	// and whenever this tab or another one changes the queue.
	useEffect(() => {
		if (typeof window === "undefined") return;
		const updateCount = () => setPendingCount(getVisiblePendingCount());
		const onOnline = () => {
			updateCount();
			void flush(false);
		};
		const onStorage = (e: StorageEvent) => {
			if (e.key === null || e.key === QUEUE_STORAGE_KEY) updateCount();
		};
		updateCount();
		if (navigator.onLine) void flush(false);

		window.addEventListener("online", onOnline);
		window.addEventListener("offline", updateCount);
		window.addEventListener(PENDING_QUEUE_EVENT, updateCount);
		window.addEventListener("storage", onStorage);
		return () => {
			window.removeEventListener("online", onOnline);
			window.removeEventListener("offline", updateCount);
			window.removeEventListener(PENDING_QUEUE_EVENT, updateCount);
			window.removeEventListener("storage", onStorage);
			if (messageTimer.current) clearTimeout(messageTimer.current);
		};
	}, [flush]);

	const handleFlush = () => {
		void flush(true);
	};

	// Only show banner if checked and (offline OR has pending items to sync)
	if (!hasChecked) return null;
	if (isOnline && pendingCount === 0 && !flushMessage) return null;

	return (
		<aside
			aria-label="Network and synchronization status"
			className="w-full border-b py-2 px-4 transition-colors text-xs mono"
			style={{
				background: isOnline ? "var(--surface)" : "var(--surface-alt)",
				color: isOnline ? "var(--ink)" : "var(--ink-inverse)",
				borderColor: "var(--rule)",
			}}
		>
			<div className="w-full mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<span
						className="inline-block w-2 h-2 rounded-full"
						style={{
							background: isOnline ? "var(--accent)" : "var(--ink-inverse)",
						}}
					/>
					<span className="font-bold tracking-wider uppercase text-[10px]">
						{!isOnline
							? "OFFLINE PWA MODE"
							: pendingCount > 0
								? "LOCAL QUEUE PENDING"
								: "SYNCHRONIZATION ACTIVE"}
					</span>
					<span
						className="hidden md:inline text-[10px]"
						style={{
							color: isOnline ? "var(--ink-muted)" : "var(--ink-inverse)",
						}}
					>
						{!isOnline
							? "// All 200 conversions execute 100% in-browser. Feedback & support queued locally."
							: flushMessage ||
								`// ${pendingCount} saved submission(s) awaiting delivery. Retried automatically.`}
					</span>
				</div>

				<div className="flex items-center gap-2">
					{isOnline && pendingCount > 0 && (
						<button
							type="button"
							onClick={handleFlush}
							disabled={isFlushing}
							className="text-[10px] font-bold py-1 px-3 border transition-colors cursor-pointer"
							style={{
								background: "var(--ink)",
								color: "var(--surface)",
								borderColor: "var(--ink)",
							}}
						>
							{isFlushing
								? "TRANSMITTING..."
								: `SYNC ${pendingCount} ITEM(S) ➔`}
						</button>
					)}
					{!isOnline && (
						<span className="text-[10px] uppercase tracking-wider font-semibold">
							100% CLIENT OFFLINE READY
						</span>
					)}
				</div>
			</div>
		</aside>
	);
}
