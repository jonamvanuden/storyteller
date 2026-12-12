import React from "react";
import { AbsoluteFill, interpolate, random, useCurrentFrame, useVideoConfig } from "remotion";

const full: React.CSSProperties = { position: "absolute", inset: 0, width: "100%", height: "100%" };

export const Halftone: React.FC<{ size: number; opacity?: number }> = ({ size, opacity = 0.32 }) => (
  <AbsoluteFill
    style={{
      backgroundImage: `radial-gradient(circle, rgba(0,0,0,0.9) ${size * 0.18}px, transparent ${size * 0.26}px)`,
      backgroundSize: `${size}px ${size}px`,
      mixBlendMode: "multiply",
      opacity,
    }}
  />
);

export const Grain: React.FC<{ opacity?: number }> = ({ opacity = 0.16 }) => {
  const frame = useCurrentFrame();
  const id = `grain${frame % 8}`;
  return (
    <svg style={{ ...full, mixBlendMode: "overlay", opacity }} preserveAspectRatio="none">
      <filter id={id}>
        <feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="2" seed={frame % 8} stitchTiles="stitch" />
        <feColorMatrix type="saturate" values="0" />
      </filter>
      <rect width="100%" height="100%" filter={`url(#${id})`} />
    </svg>
  );
};

export const Vignette: React.FC<{ strength?: number; color?: string }> = ({ strength = 0.7, color = "0,0,0" }) => (
  <AbsoluteFill style={{ background: `radial-gradient(ellipse at center, transparent 50%, rgba(${color},${strength}) 100%)` }} />
);

/** Manga focus lines radiating to the centre. Re-drawn every 2 frames for the hand-drawn jitter. */
export const SpeedLines: React.FC<{ startFrame: number; color?: string }> = ({ startFrame, color = "#000" }) => {
  const frame = useCurrentFrame();
  const { width: w, height: h, fps } = useVideoConfig();
  const t = frame - startFrame;
  const opacity = interpolate(t, [0, 4, fps * 1.2, fps * 2], [0, 0.95, 0.85, 0.45], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const seed = Math.floor(frame / 2);
  const cx = w / 2;
  const cy = h * 0.45;
  const R = Math.hypot(w, h);
  const n = 110;
  const polys: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + random(`a${seed}-${i}`) * 0.05;
    const inner = Math.min(w, h) * (0.3 + random(`r${seed}-${i}`) * 0.22);
    const width = 0.004 + random(`w${seed}-${i}`) * 0.012;
    const x1 = cx + Math.cos(a) * inner;
    const y1 = cy + Math.sin(a) * inner;
    const x2 = cx + Math.cos(a - width) * R;
    const y2 = cy + Math.sin(a - width) * R;
    const x3 = cx + Math.cos(a + width) * R;
    const y3 = cy + Math.sin(a + width) * R;
    polys.push(`${x1},${y1} ${x2},${y2} ${x3},${y3}`);
  }
  return (
    <svg style={{ ...full, opacity }} viewBox={`0 0 ${w} ${h}`}>
      {polys.map((p, i) => (
        <polygon key={i} points={p} fill={color} />
      ))}
    </svg>
  );
};

/** Horizontal motion streaks. */
export const ActionLines: React.FC = () => {
  const frame = useCurrentFrame();
  const { width: w, height: h } = useVideoConfig();
  const lines = Array.from({ length: 46 }, (_, i) => {
    const y = random(`ay${i}`) * h;
    const len = w * (0.25 + random(`al${i}`) * 0.5);
    const speed = w * (0.06 + random(`as${i}`) * 0.05);
    const x = w - ((random(`ax${i}`) * (w + len) + frame * speed) % (w + len));
    return { x, y, len, th: 2 + random(`at${i}`) * 5 };
  });
  return (
    <svg style={{ ...full, opacity: 0.55, mixBlendMode: "screen" }} viewBox={`0 0 ${w} ${h}`}>
      {lines.map((l, i) => (
        <rect key={i} x={l.x} y={l.y} width={l.len} height={l.th} fill="#fff" />
      ))}
    </svg>
  );
};

export const Rain: React.FC<{ density?: number }> = ({ density = 1 }) => {
  const frame = useCurrentFrame();
  const { width: w, height: h } = useVideoConfig();
  const n = Math.round(150 * density);
  const slant = 0.18;
  const drops = Array.from({ length: n }, (_, i) => {
    const len = h * (0.04 + random(`rl${i}`) * 0.05);
    const speed = h * (0.045 + random(`rs${i}`) * 0.03);
    const y = ((random(`ry${i}`) * (h + len) + frame * speed) % (h + len)) - len;
    const x = random(`rx${i}`) * (w + h * slant) - y * slant;
    return { x, y, len, o: 0.25 + random(`ro${i}`) * 0.4, th: 1.5 + random(`rt${i}`) * 2 };
  });
  return (
    <svg style={{ ...full }} viewBox={`0 0 ${w} ${h}`}>
      {drops.map((d, i) => (
        <line key={i} x1={d.x} y1={d.y} x2={d.x - d.len * slant} y2={d.y + d.len} stroke={`rgba(235,240,255,${d.o})`} strokeWidth={d.th} strokeLinecap="round" />
      ))}
    </svg>
  );
};

export const Dust: React.FC = () => {
  const frame = useCurrentFrame();
  const { width: w, height: h, fps } = useVideoConfig();
  const t = frame / fps;
  return (
    <svg style={{ ...full, mixBlendMode: "screen" }} viewBox={`0 0 ${w} ${h}`}>
      {Array.from({ length: 45 }, (_, i) => {
        const x = (random(`dx${i}`) * w + Math.sin(t * 0.6 + i) * w * 0.02 + t * w * 0.01) % w;
        const y = (random(`dy${i}`) * h - t * h * (0.01 + random(`dv${i}`) * 0.02) + h) % h;
        const r = w * (0.002 + random(`dr${i}`) * 0.004);
        return <circle key={i} cx={x} cy={y} r={r} fill={`rgba(255,250,235,${0.25 + random(`do${i}`) * 0.4})`} />;
      })}
    </svg>
  );
};

export const Flash: React.FC<{ at: number; color?: string; length?: number }> = ({ at, color = "#fff", length = 8 }) => {
  const frame = useCurrentFrame();
  const o = frame < at ? 0 : interpolate(frame - at, [0, length], [0.95, 0], { extrapolateRight: "clamp" });
  return o > 0 ? <AbsoluteFill style={{ background: color, opacity: o }} /> : null;
};

/** Static paper texture (fibres + slight tone), multiplied over the image. */
export const Paper: React.FC<{ warm?: boolean }> = ({ warm }) => (
  <>
    <svg style={{ ...full, mixBlendMode: "multiply", opacity: warm ? 0.22 : 0.12 }} preserveAspectRatio="none">
      <filter id="paper">
        <feTurbulence type="fractalNoise" baseFrequency="0.6" numOctaves="3" seed={3} />
        <feColorMatrix type="saturate" values="0" />
      </filter>
      <rect width="100%" height="100%" filter="url(#paper)" />
    </svg>
    {warm && <AbsoluteFill style={{ background: "radial-gradient(ellipse at center, rgba(255,244,220,0) 55%, rgba(170,120,60,0.28) 100%)", mixBlendMode: "multiply" }} />}
  </>
);
