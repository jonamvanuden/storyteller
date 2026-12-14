import { captionAfterOpener } from "./opener.js";
import React from "react";
import { AbsoluteFill, Audio, interpolate, Sequence, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { Timeline } from "../types.js";
import { layout, type ShotLayout } from "./layout.js";
import { ShotView } from "./Shot.js";
import { getArtStyle, type CaptionStyle } from "../styles.js";

export interface FilmProps {
  timeline: Timeline;
  captions: boolean;
  /** Path inside the public dir, or null. */
  music: string | null;
  musicVolume: number;
  titleCard: boolean;
  [key: string]: unknown;
}

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

export const Film: React.FC<FilmProps> = ({ timeline, captions, music, musicVolume, titleCard }) => {
  const { fps } = useVideoConfig();
  const { shots, total } = layout(timeline);
  const mono = (timeline.colorMode ?? "monochrome") !== "color";
  const art = getArtStyle(timeline.artStyle);
  const accent = timeline.accentColor;
  const ramp = Math.round(fps * 0.25);

  // music ducking: dip under the narrator with short ramps
  const speech = shots.filter((s) => s.speechFrames > 0).map((s) => [s.from, s.from + s.speechFrames] as const);
  const musicVol = (f: number) => {
    let duck = 0;
    for (const [a, b] of speech) {
      const v = interpolate(f, [a - ramp, a, b, b + ramp * 2], [0, 1, 1, 0], clamp);
      if (v > duck) duck = v;
    }
    const fade = interpolate(f, [0, fps * 1.5, total - fps * 2.5, total], [0, 1, 1, 0], clamp);
    return musicVolume * fade * (1 - 0.72 * duck);
  };

  return (
    <AbsoluteFill style={{ background: "#000" }}>
      {shots.map((l) => (
        <Sequence key={l.shot.id} from={l.from - l.lead} durationInFrames={l.frames + l.lead} name={l.shot.id}>
          <ShotView l={l} mono={mono} accent={accent} art={art} />
        </Sequence>
      ))}
      {shots.map((l) =>
        l.shot.audio ? (
          <Sequence key={`a${l.shot.id}`} from={l.from} durationInFrames={l.frames} name={`voice ${l.shot.id}`}>
            <Audio src={staticFile(l.shot.audio)} />
          </Sequence>
        ) : null,
      )}
      {music && <Audio src={staticFile(music)} loop volume={musicVol} />}
      {captions &&
        shots.map((l) =>
          captionText(l, titleCard ? timeline.opener : undefined) ? (
            <Sequence key={`c${l.shot.id}`} from={l.from} durationInFrames={l.frames} name={`caption ${l.shot.id}`}>
              <Caption l={l} text={captionText(l, titleCard ? timeline.opener : undefined)} accent={accent} variant={art.caption} />
            </Sequence>
          ) : null,
        )}
      {titleCard && (timeline.opener || timeline.title || timeline.hook) && (
        // opening line + hook question: fully readable from frame 0 (the preview frame) for the whole first shot.
        // The first narration line, not the story's title: a scroller doesn't know the title, the line is the hook.
        <Sequence from={0} durationInFrames={Math.min(total, Math.max(Math.round(fps * 2.8), shots[0]?.frames ?? 0))} name="title">
          <TitleCard title={timeline.opener ?? timeline.title} hook={timeline.hook} accent={accent} variant={art.caption} />
        </Sequence>
      )}
    </AbsoluteFill>
  );
};

/** Manga narration box: pops in, words appear in step with the narrator. */
/** Box look per art style. */
function captionLook(v: CaptionStyle, size: number, accent?: string): React.CSSProperties {
  const b = Math.max(3, size / 9);
  switch (v) {
    case "comic":
      return { background: "#ffe14d", color: "#111", border: `${b}px solid #111`, boxShadow: `${size / 5}px ${size / 5}px 0 #111`, fontFamily: '"Comic Sans MS", "Arial Black", sans-serif', textTransform: "uppercase", fontWeight: 800 };
    case "anime":
      return { background: "rgba(10,12,24,0.72)", color: "#fff", border: "none", borderRadius: size * 0.5, boxShadow: "0 6px 24px rgba(0,0,0,0.35)", fontWeight: 600, textShadow: "0 2px 6px rgba(0,0,0,0.6)" };
    case "storybook":
      return { background: "rgba(255,250,238,0.92)", color: "#3b2a1a", border: `2px solid rgba(110,80,50,0.5)`, borderRadius: size * 0.7, fontFamily: 'Georgia, "Palatino Linotype", serif', fontWeight: 500, fontStyle: "italic", boxShadow: "0 4px 16px rgba(80,50,20,0.25)" };
    case "noir":
      return { background: "#0a0a0a", color: "#f1f1f1", border: `2px solid ${accent ?? "#f1f1f1"}`, fontFamily: '"Courier New", Courier, monospace', fontWeight: 700, letterSpacing: "0.02em" };
    case "pixel":
      return { background: "#1a1c2c", color: "#f4f4f4", border: `${b}px solid #f4f4f4`, boxShadow: `${b}px ${b}px 0 #000`, fontFamily: '"Lucida Console", "Courier New", monospace', fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em" };
    case "clean":
      return { background: "#ffffff", color: "#111", border: `${Math.max(2, b * 0.7)}px solid #111`, borderRadius: size * 0.25, fontFamily: '"Segoe Print", "Comic Sans MS", "Segoe UI", sans-serif', fontWeight: 700 };
    case "manga":
    default:
      return { background: "#fbfaf6", color: "#0b0b0b", border: `${b}px solid #0b0b0b`, boxShadow: `${size / 4}px ${size / 4}px 0 ${accent ?? "#0b0b0b"}`, fontFamily: '"Segoe UI", "Helvetica Neue", Arial, sans-serif', fontWeight: 700 };
  }
}

/** Shot 1 shows the opening line at the top, so its caption leaves that sentence out. */
function captionText(l: ShotLayout, opener: string | undefined) {
  return l.from === 0 ? captionAfterOpener(l.shot.caption, opener) : l.shot.caption;
}

const Caption: React.FC<{ l: ShotLayout; text: string; accent?: string; variant: CaptionStyle }> = ({ l, text, accent, variant }) => {
  const f = useCurrentFrame();
  const { fps, width: w, height: h } = useVideoConfig();
  const words = text.split(/\s+/).filter(Boolean);
  const speak = Math.max(1, l.speechFrames || l.frames * 0.8);
  // the first shot is the thumbnail: its whole line is readable from frame 0, not word by word
  const first = l.from === 0;
  const shown = first ? words.length : Math.ceil(words.length * Math.min(1, (f + 2) / (speak * 0.92)));
  const pop = first ? 1 : spring({ frame: f, fps, config: { damping: 13, stiffness: 210, mass: 0.6 } });
  const out = interpolate(f, [l.frames - 6, l.frames], [1, 0], clamp);
  const vertical = h > w;
  const size = Math.round(Math.min(w, h) * (vertical ? 0.046 : 0.04));
  const tilt = (l.shot.id.charCodeAt(l.shot.id.length - 1) % 2 ? -1 : 1) * 1.2;
  return (
    <AbsoluteFill style={{ justifyContent: vertical ? "flex-start" : "flex-end", alignItems: "center", pointerEvents: "none" }}>
      <div
        style={{
          marginTop: vertical ? h * 0.68 : 0,
          marginBottom: vertical ? 0 : h * 0.07,
          maxWidth: w * (vertical ? 0.84 : 0.7),
          ...captionLook(variant, size, accent),
          padding: `${size * 0.45}px ${size * 0.7}px`,
          fontSize: size,
          lineHeight: 1.28,
          textAlign: "center",
          transform: `scale(${0.75 + 0.25 * pop}) rotate(${variant === "anime" || variant === "storybook" ? 0 : tilt * (1.6 - 0.6 * pop)}deg)`,
          opacity: Math.min(pop * 1.4, 1) * out,
        }}
      >
        {words.map((word, i) => (
          <span key={i} style={{ opacity: i < shown ? 1 : 0.12 }}>
            {word}
            {i < words.length - 1 ? " " : ""}
          </span>
        ))}
      </div>
    </AbsoluteFill>
  );
};

const TitleCard: React.FC<{ title?: string; hook?: string; accent?: string; variant: CaptionStyle }> = ({ title, hook, accent, variant }) => {
  const f = useCurrentFrame();
  const { fps, width: w, height: h, durationInFrames } = useVideoConfig();
  // fully there at frame 0 (it is the thumbnail); only a small punch-in settles over the first frames
  const settle = spring({ frame: f, fps, config: { damping: 12, stiffness: 260 } });
  const out = interpolate(f, [durationInFrames - 8, durationInFrames], [1, 0], clamp);
  // a whole sentence must still fit the calm top of the frame: shrink with length (2-word titles stay big)
  const chars = (title ?? "").length;
  const size = Math.round(Math.min(w, h) * (chars <= 24 ? 0.085 : Math.max(0.05, 0.085 * Math.sqrt(24 / chars))));
  const hookSize = Math.round(Math.min(w, h) * 0.062);
  return (
    <AbsoluteFill style={{ justifyContent: "flex-start", alignItems: "center", opacity: out, gap: size * 0.35 }}>
      {title && <div
        style={{
          marginTop: h * (h > w ? 0.06 : 0.05),
          transform: `scale(${1.08 - 0.08 * settle}) rotate(-3deg)`,
          background: variant === "comic" ? "#e2322b" : variant === "storybook" ? "rgba(255,250,238,0.95)" : variant === "anime" ? "rgba(10,12,24,0.8)" : variant === "clean" ? "#fff" : "#0b0b0b",
          color: variant === "storybook" ? "#3b2a1a" : variant === "clean" ? "#111" : variant === "comic" ? "#ffe14d" : "#fbfaf6",
          border: variant === "clean" ? `${size / 12}px solid #111` : undefined,
          borderRadius: variant === "storybook" || variant === "anime" ? size * 0.4 : undefined,
          padding: `${size * 0.25}px ${size * 0.55}px`,
          fontFamily:
            variant === "storybook" ? 'Georgia, "Palatino Linotype", serif' : variant === "noir" ? '"Courier New", monospace' : variant === "pixel" ? '"Lucida Console", monospace' : '"Arial Black", Impact, "Segoe UI", sans-serif',
          fontWeight: 900,
          fontSize: size,
          letterSpacing: size * 0.06,
          textTransform: "uppercase",
          borderBottom: `${size / 7}px solid ${accent ?? "#e2322b"}`,
          maxWidth: w * 0.9,
          textAlign: "center",
          lineHeight: 1.05,
        }}
      >
        {title}
      </div>}
      {hook && (
        <div
          style={{
            marginTop: title ? 0 : h * (h > w ? 0.06 : 0.05),
            maxWidth: w * 0.88,
            padding: `${hookSize * 0.25}px ${hookSize * 0.5}px`,
            background: accent ?? "#e2322b",
            color: "#fff",
            fontFamily: '"Arial Black", Impact, "Segoe UI", sans-serif',
            fontWeight: 900,
            fontSize: hookSize,
            lineHeight: 1.08,
            textAlign: "center",
            textTransform: "uppercase",
            textShadow: "0 2px 0 rgba(0,0,0,.45)",
            transform: `scale(${1.08 - 0.08 * settle}) rotate(2deg)`,
          }}
        >
          {hook}
        </div>
      )}
    </AbsoluteFill>
  );
};
