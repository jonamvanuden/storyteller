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


/** Old story styles may contain prose ("deep crimson") rather than a valid CSS colour. */
export function openingAccent(accent?: string): string {
  const value = accent?.trim().toLowerCase() ?? "";
  const hex = value.match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    const rgb = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
    // Keep the decorative stripe visibly coloured, even with old monochrome styles.
    if (Math.max(...rgb) - Math.min(...rgb) >= 35 && Math.max(...rgb) >= 100) return "#" + full;
  }
  const palette: [RegExp, string][] = [
    [/\b(crimson|scarlet|burgundy|maroon|red)\b/, "#e2322b"],
    [/\b(teal|turquoise|cyan|aqua)\b/, "#13b9cb"],
    [/\b(orange|amber|copper)\b/, "#ff9138"],
    [/\b(yellow|gold|golden)\b/, "#ffce35"],
    [/\b(green|lime|emerald)\b/, "#45cf69"],
    [/\b(blue|azure|cobalt|navy)\b/, "#4389ff"],
    [/\b(purple|violet|lavender)\b/, "#ab72f0"],
    [/\b(pink|magenta|fuchsia|rose)\b/, "#ef5ba5"],
  ];
  return palette.find(([pattern]) => pattern.test(value))?.[1] ?? "#e2322b";
}

/** Two quick beats and a rest. Frame zero is already full size and fully opaque. */
export const OPENING_HEARTBEAT_MS = 1000;
export const OPENING_HEARTBEAT_KEYS: readonly (readonly [number, number])[] = [
  [0, 1], [100, 1.07], [230, 1], [340, 1.045], [510, 1], [1000, 1],
];
export const OPENING_TILT = -3;
export function openingHeartbeat(frame: number, fps: number): number {
  const ms = (Math.max(0, frame) * 1000 / fps) % OPENING_HEARTBEAT_MS;
  for (let i = 1; i < OPENING_HEARTBEAT_KEYS.length; i++) {
    const [end, to] = OPENING_HEARTBEAT_KEYS[i]!;
    if (ms <= end) {
      const [start, from] = OPENING_HEARTBEAT_KEYS[i - 1]!;
      const t = (ms - start) / (end - start);
      return from + (to - from) * t;
    }
  }
  return 1;
}

/** ASS uses positive angles for counterclockwise rotation, and BGR colour. */
export function openingAssAccent(accent?: string): string {
  const hex = openingAccent(accent).slice(1);
  return "&H00" + hex.slice(4, 6) + hex.slice(2, 4) + hex.slice(0, 2);
}

/** Same deterministic heartbeat as Remotion, encoded as ASS scale transforms. */
export function openingAssMotion(durationMs: number, stripe: number): string {
  const tags = ["\\frz" + -OPENING_TILT, "\\xshad0", "\\yshad" + stripe, "\\fscx100", "\\fscy100"];
  for (let base = 0; base < durationMs; base += OPENING_HEARTBEAT_MS) {
    for (let i = 1; i < OPENING_HEARTBEAT_KEYS.length; i++) {
      const [start, from] = OPENING_HEARTBEAT_KEYS[i - 1]!;
      const [end, to] = OPENING_HEARTBEAT_KEYS[i]!;
      if (base + start >= durationMs || from === to) continue;
      const scale = +(to * 100).toFixed(2);
      tags.push("\\t(" + (base + start) + "," + (base + end) + ",\\fscx" + scale + "\\fscy" + scale + ")");
    }
  }
  return "{" + tags.join("") + "}";
}
