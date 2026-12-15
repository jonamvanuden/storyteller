import React from "react";
import { AbsoluteFill, Easing, Img, OffthreadVideo, interpolate, random, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { ShotLayout } from "./layout.js";
import { ActionLines, Dust, Flash, Grain, Halftone, Paper, Rain, SpeedLines, Vignette } from "./effects.js";
import type { ArtStyle } from "../styles.js";

const ease = Easing.bezier(0.33, 0, 0.2, 1);
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

interface CameraState {
  scale: number;
  x: number; // % of frame
  y: number;
  rot: number; // deg
  blur: number; // px
}

/** Camera move for a shot. `f` = frames since the shot's sequence began (lead included). */
function camera(preset: string, f: number, total: number, lead: number, fps: number): CameraState {
  const p = ease(Math.min(1, Math.max(0, f / Math.max(1, total))));
  const t = f / fps;
  const hit = f - lead; // frames since the actual cut
  const c: CameraState = { scale: 1, x: 0, y: 0, rot: 0, blur: 0 };
  const sp = (damping: number, stiffness: number) => spring({ frame: Math.max(0, hit), fps, config: { damping, stiffness, mass: 0.6 } });
  switch (preset) {
    case "static":
      c.scale = 1.04 + 0.012 * Math.sin(t * 1.3);
      break;
    case "drift":
      c.scale = 1.08 + 0.05 * p;
      c.x = interpolate(p, [0, 1], [-1.8, 1.8]);
      c.y = 0.6 * Math.sin(t * 0.9);
      break;
    case "slowPushIn":
      c.scale = 1.02 + 0.24 * p;
      break;
    case "slowPullOut":
      c.scale = 1.28 - 0.24 * p;
      break;
    case "panLeft":
      c.scale = 1.3;
      c.x = interpolate(p, [0, 1], [-9, 9]);
      break;
    case "panRight":
      c.scale = 1.3;
      c.x = interpolate(p, [0, 1], [9, -9]);
      break;
    case "panUp":
      c.scale = 1.3;
      c.y = interpolate(p, [0, 1], [-9, 9]);
      break;
    case "panDown":
      c.scale = 1.3;
      c.y = interpolate(p, [0, 1], [9, -9]);
      break;
    case "impactZoom": {
      const s = sp(7, 220);
      c.scale = 1.02 + 0.32 * s + 0.05 * p;
      c.blur = interpolate(hit, [0, 3, 7], [0, 6, 0], clamp);
      break;
    }
    case "crashZoom": {
      const s = sp(12, 320);
      c.scale = 1 + 0.65 * s + 0.04 * p;
      c.blur = interpolate(hit, [0, 2, 6], [0, 10, 0], clamp);
      break;
    }
    case "dutchTilt":
      c.scale = 1.3 + 0.07 * p;
      c.rot = interpolate(p, [0, 1], [-7.5, -4]);
      break;
    case "shake":
      c.scale = 1.12 + 0.04 * p;
      break;
    default:
      c.scale = 1.04 + 0.12 * p;
  }
  return c;
}

/** Decaying hand-held shake, strongest right after the cut. */
function shake(seed: string, f: number, lead: number, fps: number, strength: number) {
  const hit = f - lead;
  const decay = interpolate(hit, [0, fps * 0.9], [1, 0.15], clamp);
  const amp = strength * decay;
  const k = Math.floor(f / 2);
  return { x: (random(`${seed}x${k}`) - 0.5) * amp, y: (random(`${seed}y${k}`) - 0.5) * amp, r: (random(`${seed}r${k}`) - 0.5) * amp * 0.4 };
}

export const ShotView: React.FC<{ l: ShotLayout; mono: boolean; accent?: string; art: ArtStyle }> = ({ l, mono, art }) => {
  const raw = useCurrentFrame();
  const { fps, width: w } = useVideoConfig();
  // limited animation: camera and texture update in steps (pixel art)
  const step = Math.max(1, Math.round(fps / 6));
  const f = art.stepped ? Math.floor(raw / step) * step : raw;
  const { shot, lead, frames } = l;
  const fx = new Set(shot.effects);
  const total = lead + frames;
  const cam = camera(shot.camera, f, total, lead, fps);

  if (fx.has("shake") || shot.camera === "shake" || shot.camera === "impactZoom" || shot.camera === "crashZoom") {
    const strength = shot.camera === "shake" || fx.has("shake") ? 2.2 : 1.1;
    const s = shake(shot.id, f, lead, fps, strength);
    cam.x += s.x;
    cam.y += s.y;
    cam.rot += s.r;
    cam.scale = Math.max(cam.scale, 1.08);
  }

  // ---- transition into this shot
  const tp = lead > 0 ? ease(Math.min(1, f / lead)) : 1;
  const wrap: React.CSSProperties = {};
  let slashEdge: number | null = null;
  switch (shot.transition) {
    case "fade":
      wrap.opacity = tp;
      break;
    case "slash": {
      const x = interpolate(tp, [0, 1], [-35, 135]);
      wrap.clipPath = `polygon(-40% 0%, ${x + 18}% 0%, ${x - 18}% 100%, -40% 100%)`;
      slashEdge = tp < 1 ? x : null;
      break;
    }
    case "wipe":
      wrap.clipPath = `inset(0% 0% ${(1 - tp) * 100}% 0%)`;
      break;
    case "whip":
      wrap.transform = `translateX(${(1 - tp) * 100}%)`;
      wrap.filter = `blur(${(1 - tp) * 24}px)`;
      break;
    case "zoom":
      wrap.transform = `scale(${interpolate(tp, [0, 1], [2.4, 1])})`;
      wrap.opacity = interpolate(tp, [0, 0.5, 1], [0, 1, 1]);
      wrap.filter = `blur(${(1 - tp) * 14}px)`;
      break;
    case "cut":
    default: {
      // tiny punch-in on hard cuts so even cuts feel kinetic
      const punch = interpolate(f - lead, [0, 5], [1.035, 1], clamp);
      wrap.transform = `scale(${punch})`;
    }
  }

  const imgFilter = [
    fx.has("flashback") ? "grayscale(0.65) sepia(0.35) contrast(0.85) brightness(1.1)" : "",
    cam.blur > 0.2 ? `blur(${cam.blur}px)` : "",
    mono && !fx.has("flashback") ? (art.id === "noir" ? "grayscale(1) contrast(1.3)" : "contrast(1.08)") : "",
  ]
    .filter(Boolean)
    .join(" ");

  const glitchOn = fx.has("glitch") && (f - lead < 10 || random(`g${shot.id}${Math.floor(f / 3)}`) > 0.88);
  // "Add animations": the clip plays from the start of the shot (its frame 0 is the panel), then its last frame holds
  const clipFrames = shot.video ? Math.round((shot.videoSeconds ?? 3) * fps) : 0;
  const playing = Boolean(shot.video) && raw < clipFrames;
  const src = staticFile(shot.video && shot.hold && !playing ? shot.hold : shot.image);
  if (art.texture.boil) {
    // hand-drawn "line boil": the drawing jitters slightly every few frames
    const k = Math.floor(raw / 4);
    cam.x += (random(`bx${shot.id}${k}`) - 0.5) * 0.25;
    cam.y += (random(`by${shot.id}${k}`) - 0.5) * 0.25;
    cam.rot += (random(`br${shot.id}${k}`) - 0.5) * 0.3;
    cam.scale = Math.max(cam.scale, 1.02);
  }
  const transform = `scale(${cam.scale}) translate(${cam.x / cam.scale}%, ${cam.y / cam.scale}%) rotate(${cam.rot}deg)`;
  const imgStyle: React.CSSProperties = {
    position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", transform, filter: imgFilter || undefined,
    imageRendering: art.id === "pixel" ? "pixelated" : undefined,
  };
  const first = l.from === 0;
  const flashAt = !first && (shot.transition === "flash" || fx.has("flash")) ? lead : null;

  return (
    <AbsoluteFill style={{ overflow: "hidden", background: "#000", ...wrap }}>
      {playing ? <OffthreadVideo src={staticFile(shot.video!)} muted style={imgStyle} /> : <Img src={src} style={imgStyle} />}
      {glitchOn && (
        <>
          <Img src={src} style={{ ...imgStyle, transform: `${transform} translateX(1.2%)`, mixBlendMode: "screen", opacity: 0.55, filter: "sepia(1) saturate(9) hue-rotate(-50deg)" }} />
          <Img src={src} style={{ ...imgStyle, transform: `${transform} translateX(-1.2%)`, mixBlendMode: "screen", opacity: 0.55, filter: "sepia(1) saturate(9) hue-rotate(150deg)" }} />
        </>
      )}
      {fx.has("halftone") && <Halftone size={Math.max(4, Math.round(w / 170))} />}
      {fx.has("rain") && <Rain />}
      {fx.has("dust") && <Dust />}
      {fx.has("actionLines") && <ActionLines />}
      {fx.has("speedLines") && <SpeedLines startFrame={lead} />}
      {fx.has("flashback") && (
        <>
          <Vignette strength={0.85} color="255,250,240" />
          <AbsoluteFill style={{ background: "#fff8e8", opacity: 0.06 + 0.05 * random(`fl${Math.floor(f / 2)}`) }} />
        </>
      )}
      {fx.has("vignette") && !fx.has("flashback") && <Vignette />}
      {art.texture.paper && <Paper warm={art.id === "storybook"} />}
      {fx.has("grain") && art.texture.grain > 0 && <Grain opacity={art.texture.grain} />}
      {flashAt !== null && <Flash at={flashAt} />}
      {slashEdge !== null && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: "#fff",
            clipPath: `polygon(${slashEdge + 17}% 0%, ${slashEdge + 19.5}% 0%, ${slashEdge - 16.5}% 100%, ${slashEdge - 19}% 100%)`,
          }}
        />
      )}
    </AbsoluteFill>
  );
};
