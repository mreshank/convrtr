"use client";

import { useUser } from "@clerk/react";
import { useEffect } from "react";
import { setRetentionTier } from "@/core/history/store";

/**
 * Grants the signed-in 90-day history window on this device.
 *
 * Mounted once inside ClerkProvider. It only ever upgrades: signing out (or
 * an expired session) leaves the window alone, because downgrading would
 * make the next history read permanently delete days 31-90.
 */
export function RetentionTierSync() {
	const { isLoaded, isSignedIn } = useUser();
	useEffect(() => {
		if (isLoaded && isSignedIn) setRetentionTier("extended");
	}, [isLoaded, isSignedIn]);
	return null;
}
