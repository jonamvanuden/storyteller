import React from "react";
import { AbsoluteFill, Audio, interpolate, Sequence, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { Timeline } from "../types.js";
import { layout, type ShotLayout } from "./layout.js";
import { ShotView } from "./Shot.js";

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
          <ShotView l={l} mono={mono} accent={accent} />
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
          l.shot.caption ? (
            <Sequence key={`c${l.shot.id}`} from={l.from} durationInFrames={l.frames} name={`caption ${l.shot.id}`}>
              <Caption l={l} accent={accent} />
            </Sequence>
          ) : null,
        )}
      {titleCard && timeline.title && (
        <Sequence from={0} durationInFrames={Math.min(total, Math.round(fps * 2.8))} name="title">
          <TitleCard title={timeline.title} accent={accent} />
        </Sequence>
      )}
    </AbsoluteFill>
  );
};

/** Manga narration box: pops in, words appear in step with the narrator. */
const Caption: React.FC<{ l: ShotLayout; accent?: string }> = ({ l, accent }) => {
  const f = useCurrentFrame();
  const { fps, width: w, height: h } = useVideoConfig();
  const words = l.shot.caption.split(/\s+/).filter(Boolean);
  const speak = Math.max(1, l.speechFrames || l.frames * 0.8);
  const shown = Math.ceil(words.length * Math.min(1, (f + 2) / (speak * 0.92)));
  const pop = spring({ frame: f, fps, config: { damping: 13, stiffness: 210, mass: 0.6 } });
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
          background: "#fbfaf6",
          color: "#0b0b0b",
          border: `${Math.max(3, size / 9)}px solid #0b0b0b`,
          boxShadow: `${size / 4}px ${size / 4}px 0 ${accent ?? "#0b0b0b"}`,
          padding: `${size * 0.45}px ${size * 0.7}px`,
          fontFamily: '"Segoe UI", "Helvetica Neue", Arial, sans-serif',
          fontWeight: 700,
          fontSize: size,
          lineHeight: 1.28,
          textAlign: "center",
          transform: `scale(${0.75 + 0.25 * pop}) rotate(${tilt * (1.6 - 0.6 * pop)}deg)`,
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

const TitleCard: React.FC<{ title: string; accent?: string }> = ({ title, accent }) => {
  const f = useCurrentFrame();
  const { fps, width: w, height: h, durationInFrames } = useVideoConfig();
  const slam = spring({ frame: f - 4, fps, config: { damping: 10, stiffness: 240 } });
  const out = interpolate(f, [durationInFrames - 10, durationInFrames], [1, 0], clamp);
  const size = Math.round(Math.min(w, h) * 0.085);
  return (
    <AbsoluteFill style={{ justifyContent: "flex-start", alignItems: "center", opacity: out }}>
      <div
        style={{
          marginTop: h * (h > w ? 0.12 : 0.1),
          transform: `scale(${1.6 - 0.6 * slam}) rotate(-3deg)`,
          opacity: Math.min(1, slam * 2),
          background: "#0b0b0b",
          color: "#fbfaf6",
          padding: `${size * 0.25}px ${size * 0.55}px`,
          fontFamily: '"Arial Black", Impact, "Segoe UI", sans-serif',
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
      </div>
    </AbsoluteFill>
  );
};
