"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ToolsDualMarquee } from "@/components/home/ToolsDualMarquee";
import { MasterConverterClient } from "@/components/instrument/MasterConverterClient";
import { toolsByCategory } from "@/core/registry/stats";
import { BarChart } from "@/design/families/BarChart";

const QUICK_ACTIONS = [
	{ label: "HEIC ➔ JPG", href: "/image/heic-to-jpg", category: "image" },
	{ label: "MP4 ➔ GIF", href: "/video/mp4-to-gif", category: "video" },
	{ label: "PNG ➔ JPG", href: "/image/png-to-jpg", category: "image" },
	{ label: "WEBP ➔ PNG", href: "/image/webp-to-png", category: "image" },
	{ label: "MKV ➔ MP4", href: "/video/mkv-to-mp4", category: "video" },
	{ label: "WAV ➔ MP3", href: "/audio/wav-to-mp3", category: "audio" },
];

// The warp is this section's background, not the panel's: it fills the
// whole band behind the instrument. Dynamic with no SSR so the 3D stack
// stays out of the server bundle.
const SectionWarp = dynamic(() => import("@/components/effects/Hyperspeed"), {
	ssr: false,
});

/**
 * Section 2: the live converter, directly under the hero.
 *
 * Section 1 (HeroBand) is the headline on the aurora; this band is the
 * working instrument itself, running on the warp. Dropped files convert
 * on this page -- nothing here navigates away to do the work. The warp
 * cruises until a conversion surges it: pressing anywhere in the section
 * throttles it up while held, and an idle pulse surges it every few
 * seconds so the speed state reads without any input. The readout copy
 * stays the state; the canvas is only motion, hidden from assistive tech.
 *
 * Full-bleed like the hero: the negative inline margin cancels the
 * shell's own gutter so the warp reaches the glass edge to edge, and the
 * band stands a full viewport tall with its content centred.
 */
export function LiveConverterSection() {
	const [activeTab, setActiveTab] = useState<"instrument" | "registry">(
		"instrument",
	);
	const [boosted, setBoosted] = useState(false);

	useEffect(() => {
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		let surgeTimeout = 0;
		const pulse = window.setInterval(() => {
			setBoosted(true);
			surgeTimeout = window.setTimeout(() => setBoosted(false), 1600);
		}, 6000);
		return () => {
			window.clearInterval(pulse);
			window.clearTimeout(surgeTimeout);
		};
	}, []);

	return (
		<section
			aria-label="Live conversion"
			onPointerDown={() => setBoosted(true)}
			onPointerUp={() => setBoosted(false)}
			onPointerLeave={() => setBoosted(false)}
			onPointerCancel={() => setBoosted(false)}
			style={{
				position: "relative",
				overflow: "hidden",
				// No width: with auto width the negative inline margins below
				// expand the band past its wrapper to the glass on both
				// sides. An explicit 100% would pin it to the wrapper's own
				// box and leave the right gutter black.
				minHeight: "100svh",
				display: "flex",
				flexDirection: "column",
				justifyContent: "center",
				// Pulls the band up over the shell's own section rhythm so it
				// opens directly under the hero with no void between the two
				// canvases: the aurora above, the warp below, one ground.
				marginTop: "calc(var(--section-pad) * -1)",
				// Cancels the shell's horizontal gutter so the warp spans the
				// full viewport width; the panel inside stays measured.
				marginInline: "calc(var(--gap-md) * -1)",
			}}
		>
			<div
				aria-hidden="true"
				style={{
					position: "absolute",
					inset: 0,
					opacity: 0.5,
					pointerEvents: "none",
				}}
			>
				<SectionWarp boosted={boosted} />
			</div>
			<div style={{ position: "relative", width: "100%" }}>
				<div className="w-full max-w-4xl mx-auto mt-[var(--gap-md)] rounded-[var(--radius)] border border-rule bg-surface overflow-hidden">
					{/* Window Chrome Header Bar */}
					<div className="flex items-center justify-between px-[var(--gap-sm)] py-[var(--space-base)] border-b border-rule bg-ground">
						<div className="flex items-center gap-[var(--space-base)]">
							<div className="flex items-center gap-1.5">
								<span
									className="inline-block w-2.5 h-2.5 rounded-full"
									style={{ backgroundColor: "var(--rule-strong)" }}
									aria-hidden="true"
								/>
								<span
									className="inline-block w-2.5 h-2.5 rounded-full"
									style={{ backgroundColor: "var(--rule)" }}
									aria-hidden="true"
								/>
								<span
									className="inline-block w-2.5 h-2.5 rounded-full"
									style={{ backgroundColor: "var(--rule-subtle)" }}
									aria-hidden="true"
								/>
							</div>
							<span
								className="mono text-xs hidden sm:inline-block"
								style={{ color: "var(--ink-muted)", letterSpacing: "0.06em" }}
							>
								convrtr-core.wasm {"//"} v2.4.0 [CLIENT KERNEL]
							</span>
						</div>

						{/* Tab Selector */}
						<div className="flex items-center gap-1">
							<button
								type="button"
								onClick={() => setActiveTab("instrument")}
								className={`mono px-2 py-0.5 text-xs transition-colors cursor-pointer rounded-[var(--radius-control)] ${
									activeTab === "instrument"
										? "bg-surface text-ink border border-rule font-medium"
										: "text-ink-muted hover:text-ink"
								}`}
							>
								[ INSTRUMENT ]
							</button>
							<button
								type="button"
								onClick={() => setActiveTab("registry")}
								className={`mono px-2 py-0.5 text-xs transition-colors cursor-pointer rounded-[var(--radius-control)] ${
									activeTab === "registry"
										? "bg-surface text-ink border border-rule font-medium"
										: "text-ink-muted hover:text-ink"
								}`}
							>
								[ REGISTRY ]
							</button>
						</div>

						<span
							className="mono text-xs hidden md:inline-flex items-center gap-1"
							style={{ color: "var(--accent)", letterSpacing: "0.06em" }}
						>
							<span className="w-1.5 h-1.5 rounded-full bg-accent inline-block" />
							AIR-GAPPED {"//"} ZERO UPLOADS
						</span>
					</div>

					{/* Tab Body */}
					<div
						style={{ display: activeTab === "instrument" ? "block" : "none" }}
						className="p-[var(--gap-md)] flex flex-col gap-[var(--gap-md)]"
					>
						{/* The working converter, inline: dropped files convert
						    on this page, nothing navigates away to do it. */}
						<MasterConverterClient />

						{/* Popular shortcuts to individual tools */}
						<div
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "center",
								gap: "var(--space-base)",
								flexWrap: "wrap",
							}}
						>
							<span
								className="mono"
								style={{
									fontSize: "var(--mono-size)",
									color: "var(--ink-muted)",
									letterSpacing: "0.06em",
								}}
							>
								POPULAR:
							</span>
							{QUICK_ACTIONS.map((action) => (
								<Link
									key={action.label}
									href={action.href}
									className="mono text-xs px-2 py-0.5 rounded-[var(--radius-control)] border border-rule bg-surface text-ink-muted hover:text-ink hover:border-ink transition-colors"
									style={{ textDecoration: "none" }}
								>
									{action.label}
								</Link>
							))}
						</div>
					</div>

					<div
						style={{ display: activeTab === "registry" ? "block" : "none" }}
						className="p-[var(--gap-md)] flex flex-col gap-[var(--gap-md)]"
					>
						<div className="flex items-center justify-between">
							<span
								className="meta"
								style={{ color: "var(--accent)", fontSize: "var(--mono-size)" }}
							>
								REGISTRY DISTRIBUTION {"//"} 273 CONVERSION TOOLS
							</span>
							<Link
								href="/tools"
								className="mono text-xs"
								style={{ color: "var(--ink)", textDecoration: "underline" }}
							>
								VIEW ALL 273 TOOLS ➔
							</Link>
						</div>
						<BarChart data={toolsByCategory()} />
						<ToolsDualMarquee />
					</div>
				</div>
			</div>
		</section>
	);
}
