"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
	type BroadcastMessage,
	dismissBroadcast,
	getActiveBroadcastsForPath,
} from "@/lib/broadcasts";

export function BroadcastBanner() {
	const pathname = usePathname() || "/";
	const [activeBroadcasts, setActiveBroadcasts] = useState<BroadcastMessage[]>(
		[],
	);

	useEffect(() => {
		setActiveBroadcasts(getActiveBroadcastsForPath(pathname));
	}, [pathname]);

	// Render the topmost active banner
	const banner = activeBroadcasts[0];
	if (!banner) return null;
	const activeBanner = banner;

	const handleDismiss = () => {
		dismissBroadcast(activeBanner.id);
		setActiveBroadcasts((prev) => prev.filter((b) => b.id !== activeBanner.id));
	};

	const isAccent = activeBanner.level === "accent";
	const isWarning = activeBanner.level === "warning";
	const isCritical = activeBanner.level === "critical";

	const borderColor = isCritical
		? "var(--rule-strong)"
		: isWarning
			? "var(--rule-strong)"
			: isAccent
				? "var(--accent)"
				: "var(--rule)";

	const badgeColor = isAccent ? "var(--accent)" : "var(--ink)";

	return (
		<aside
			aria-label="System announcement"
			style={{
				width: "100%",
				backgroundColor: "var(--ground)",
				borderBottomWidth: "var(--rule-width)",
				borderBottomStyle: "solid",
				borderBottomColor: borderColor,
				padding: "calc(var(--space-base) / 2) var(--gap-md)",
				display: "flex",
				alignItems: "center",
				justifyContent: "space-between",
				gap: "var(--space-base)",
				zIndex: 50,
				position: "relative",
			}}
		>
			<div
				style={{
					display: "flex",
					justifyContent: "center",
					alignItems: "center",
					gap: "var(--space-base)",
					rowGap: "calc(var(--space-base) / 2)",
					flexWrap: "wrap",
					flex: 1,
					minWidth: 0,
				}}
			>
				{activeBanner.draft && (
					<span
						className="mono"
						title="Only this browser sees this draft. Publish it from the admin dashboard."
						style={{
							fontSize: "var(--mono-size)",
							color: "var(--ground)",
							backgroundColor: "var(--ink)",
							padding:
								"calc(var(--space-base) / 4) calc(var(--space-base) / 2)",
							borderRadius: "var(--radius-control)",
							letterSpacing: "0.06em",
							textTransform: "uppercase",
							whiteSpace: "nowrap",
							flexShrink: 0,
						}}
					>
						DRAFT PREVIEW {"//"} THIS BROWSER ONLY
					</span>
				)}
				<span
					className="mono"
					style={{
						fontSize: "var(--mono-size)",
						color: badgeColor,
						borderWidth: "var(--rule-width)",
						borderStyle: "solid",
						borderColor: "var(--rule)",
						padding: "calc(var(--space-base) / 4) calc(var(--space-base) / 2)",
						borderRadius: "var(--radius-control)",
						letterSpacing: "0.06em",
						textTransform: "uppercase",
						whiteSpace: "nowrap",
						flexShrink: 0,
					}}
				>
					{activeBanner.title}
				</span>
				<span
					style={{
						color: "var(--ink-muted)",
						fontSize: "var(--mono-size)",
						fontFamily: "var(--font-mono)",
					}}
				>
					{activeBanner.content}
				</span>
				{activeBanner.cta && (
					<Link
						href={activeBanner.cta.href}
						style={{
							color: "var(--ink)",
							fontFamily: "var(--font-mono)",
							fontSize: "var(--mono-size)",
							fontWeight: 600,
							textDecoration: "underline",
							textUnderlineOffset: "2px",
							whiteSpace: "nowrap",
							flexShrink: 0,
						}}
					>
						{activeBanner.cta.label}
					</Link>
				)}
			</div>

			{activeBanner.dismissible && (
				<button
					type="button"
					onClick={handleDismiss}
					aria-label="Dismiss announcement"
					style={{
						background: "transparent",
						border: "none",
						color: "var(--ink-muted)",
						cursor: "pointer",
						fontFamily: "var(--font-mono)",
						fontSize: "var(--mono-size)",
						padding: "calc(var(--space-base) / 4)",
					}}
				>
					[×]
				</button>
			)}
		</aside>
	);
}
