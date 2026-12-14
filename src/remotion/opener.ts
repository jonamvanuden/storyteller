import type { Timeline } from "../types.js";

export function firstSentence(text: string) {
  const t = text.trim();
  const m = t.match(/^[\s\S]*?[.!?…]["”’)]?(?=\s|$)/);
  return (m ? m[0] : t.split("\n")[0] ?? t).trim();
}

/** Old timeline files have no opener; their first caption is the original narration. */
export function resolveOpener(timeline: Timeline): string | undefined {
  const first = timeline.shots[0];
  if (!first) return undefined;
  const text = (first.caption ?? timeline.opener ?? "").replace(/\s+/g, " ").trim();
  return text ? firstSentence(text) : undefined;
}

/** Shared sizing for the Remotion and FFmpeg opening overlays. */
export function openingFontSize(width: number, height: number, text: string): number {
  const chars = text.length;
  return Math.round(Math.min(width, height) * (chars <= 24 ? 0.095 : Math.max(0.055, 0.095 * Math.sqrt(24 / chars))));
}

/** Legacy helper retained for callers. The opening overlay now suppresses all of shot 1's normal captions. */
export function captionAfterOpener(caption: string, opener: string | undefined): string {
  const c = caption.replace(/\s+/g, " ").trim();
  if (!opener || !c.startsWith(opener)) return caption;
  return c.slice(opener.length).trim();
}
