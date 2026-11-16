import Link from "next/link";
import SoftAurora from "@/components/effects/SoftAurora";
import { HeroActionInput } from "@/components/home/HeroActionInput";
import { PillLink } from "@/design/primitives/PillLink";
import { RotatingHook } from "@/design/primitives/RotatingHook";
import {
	HALFTONE_FRAGMENT,
	HERO_GLOW_FRAGMENT,
	ShaderSurface,
} from "@/design/texture";
import { CHROME_EXTENSION_URL } from "@/lib/site";
import { DotMatrix } from "./DotMatrix";
import { FusedHeadline } from "./FusedHeadline";

type Action = {
	href: string;
	label: string;
};

type Props = {
	lead: string;
	cont: string;
	cta: Action;
	secondary: Action;
	/** Rotating hook lines under the pills. Optional so existing callers
	 * and tests that pass only the four v2 props keep working. */
	hooks?: string[];
};

/**
 * v2's first screen: the fused headline, a pill pair, the action input and
 * the rotating hook, all on the aurora wash.
 *
 * Section 1 is the headline alone. The live converter instrument used to
 * sit inside this band; it is now Section 2 (`LiveConverterSection`), its
 * own band directly below, so the hero never competes with the demo it
 * introduces.
 *
 * The primary pill is white-filled and the secondary is a transparent outline.
 * v2 is explicit that "the outline variant is secondary, never primary"
 * (DESIGN.v2.md:138), and swapping them inverts the emphasis of the whole
 * first screen -- so a test pins the fill on one and the border on the other.
 *
 * Mint is deliberately absent from these two. It means two things in this
 * system and shape is what keeps them apart: a mint pill FILL is a call to
 * action, a mint stroke TINT is the lossless fidelity ring. The mint pill
 * belongs to v2's shell-command CTA (DESIGN.v2.md:143), not to the hero
 * primary, which v2 observes as white. Outlining anything in mint here would
 * collapse the distinction the fidelity ring depends on.
 *
 * The secondary pill's border is written as longhands, not the `border`
 * shorthand -- the same reason SiteHeader.tsx:67 and Hairline.tsx give: a
 * shorthand whose parts are all `var()` cannot be reparsed into its
 * components, so it round-trips through the CSSOM as
 * `var(--rule) var(--rule) var(--rule)` and no test could tell it apart from
 * a shorthand written with the wrong token.
 *
 * `heroGlow` and `halftone` sit behind the section's content in a plain
 * `position: relative` wrapper -- not inside `DotMatrix`'s own div, which
 * already exists to paint its grain OVER whatever it wraps (see that file's
 * own comment). Stacking order here is a CSS trap, not an assumption: a
 * `position: absolute` canvas paints AFTER a plain, non-positioned sibling
 * regardless of DOM order, because positioned descendants paint in their own
 * later stage of the stacking algorithm. Giving `<section>` its own
 * `position: relative` (auto z-index, same stage as the canvases) is what
 * puts DOM order back in charge, so the two `ShaderSurface`s -- first in the
 * tree -- land underneath it, and `DotMatrix`'s grain -- still painted last,
 * still positioned -- stays on top of all of it, unchanged.
 */
export function HeroBand({ lead, cont, cta, secondary, hooks }: Props) {
	return (
		// Full-bleed, full-height Section 1: the negative inline margin
		// cancels the shell's own gutter (the sanctioned FormatStrip escape,
		// exempted in band-gutter.test.ts) so the aurora reaches the glass
		// edge to edge, and the band stands a full viewport tall.
		<div
			style={{
				position: "relative",
				marginInline: "calc(var(--gap-md) * -1)",
			}}
		>
			<DotMatrix>
				<div style={{ position: "relative" }}>
					<ShaderSurface
						fragment={HERO_GLOW_FRAGMENT}
						// Fix round 1: 0.5 measured fine (the eyebrow/headline text
						// held 4.5:1+ throughout) but read as invisible in a real
						// screenshot -- raised alongside the bar width/shimmer floor
						// in heroGlow.ts itself so the bars register as a visible,
						// deliberate stroke rather than a value only a pixel sampler
						// could find.
						intensity={0.85}
						label="hero-glow"
					/>
					<ShaderSurface
						fragment={HALFTONE_FRAGMENT}
						// 0.4 put the brightest dot at 0.4 x `--rule` -- channels
						// 19, 20, 22 on black, a 19/255 delta no one was ever going to
						// read as a halftone. 0.75 is a ceiling rather than a taste:
						// `u_intensity` scales the mix toward `--rule` directly, so the
						// densest dot lands near 36, 38, 41, and the grey half of the
						// fused headline (`--ink-muted`) measures 5.19:1 against THAT
						// ground rather than against the black beside it -- the ground
						// is the whole claim, and this project has twice filed a
						// contrast number measured against the wrong one. Full `--rule`
						// (48, 50, 54) is where the same grey drops to 4.39:1 and fails
						// AA: the exact ground `DotMatrix`'s grain had to be moved off.
						//
						// Channel numbers, never a colour function: the palette sweep in
						// `tokens.test.ts` reads comments as well as code, so spelling
						// one out here -- even to explain this rule -- fails it.
						intensity={0.75}
						label="hero-halftone"
					/>
					{/* Ambient aurora wash behind the hero content: the full-bleed
				    background of Section 1, top to bottom. Three dimmed bands
				    grafted high, middle and low overlap into one continuous
				    glow filling the viewport instead of striping it; each peak
				    stays low so the pills and headline keep their contrast and
				    the call-to-action stays the brightest thing on screen.
				    Mouse interaction is off: this is atmosphere, not an
				    instrument. */}
					<div
						aria-hidden="true"
						style={{
							position: "absolute",
							inset: 0,
							opacity: 0.5,
							pointerEvents: "none",
						}}
					>
						<SoftAurora
							speed={0.4}
							scale={1.0}
							brightness={0.22}
							bandHeight={0.25}
							bandSpread={3.2}
							enableMouseInteraction={false}
						/>
						<SoftAurora
							speed={0.35}
							scale={1.1}
							brightness={0.22}
							bandHeight={0.5}
							bandSpread={3.2}
							enableMouseInteraction={false}
						/>
						<SoftAurora
							speed={0.3}
							scale={1.0}
							brightness={0.22}
							bandHeight={0.75}
							bandSpread={3.2}
							enableMouseInteraction={false}
						/>
					</div>
					<section
						style={{
							position: "relative",
							zIndex: 2,
							maxWidth: "var(--max-width)",
							margin: "0 auto",
							width: "100%",
							// Vertical only -- the horizontal gutter is `EditorialPage`'s
							// shell's job now (see its own comment). Keeping a horizontal
							// value here too would double-gutter this band: the shell's
							// padding plus this section's own would inset it twice as far
							// as every sibling band.
							padding: "var(--gap-lg) 0",
							// A full viewport tall, content centred: Section 1 is a
							// screen, not a strip.
							minHeight: "100svh",
							display: "flex",
							flexDirection: "column",
							justifyContent: "center",
							gap: "var(--gap-md)",
						}}
					>
						<div className="flex items-center justify-center gap-[var(--space-base)] flex-wrap text-center">
							<p
								className="meta"
								style={{ color: "var(--ink-muted)", margin: 0 }}
							>
								Private by design {"//"} WebAssembly sandbox
							</p>
							<Link
								href={CHROME_EXTENSION_URL}
								target="_blank"
								rel="noopener noreferrer"
								style={{
									display: "inline-flex",
									alignItems: "center",
									fontFamily: "var(--font-mono)",
									fontSize: "var(--mono-size)",
									color: "var(--ink)",
									borderWidth: "var(--rule-width)",
									borderStyle: "solid",
									borderColor: "var(--rule)",
									backgroundColor: "var(--surface)",
									padding: "calc(var(--space-base) / 4) var(--space-base)",
									borderRadius: "var(--radius-pill)",
									textDecoration: "none",
									letterSpacing: "0.06em",
									textTransform: "uppercase",
								}}
							>
								Chrome Extension [Live] ↗
							</Link>
						</div>

						<div className="text-center flex justify-center">
							<FusedHeadline as="h1" lead={lead} cont={cont} />
						</div>

						<div className="flex justify-center w-full">
							<HeroActionInput />
						</div>

						<div
							className="relative z-10 flex flex-wrap justify-center items-center gap-[var(--gap-sm)]"
							style={{
								marginTop: "var(--space-base)",
							}}
						>
							<PillLink href={cta.href} variant="fill">
								{cta.label}
							</PillLink>
							<PillLink href={secondary.href} variant="outline">
								{secondary.label}
							</PillLink>
						</div>

						{hooks && hooks.length > 0 && (
							<div
								className="flex justify-center text-center"
								style={{ marginTop: "var(--gap-sm)" }}
							>
								<RotatingHook lines={hooks} />
							</div>
						)}
					</section>
				</div>
			</DotMatrix>
		</div>
	);
}
