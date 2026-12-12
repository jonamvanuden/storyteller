import React from "react";
import { Composition, registerRoot } from "remotion";
import { Film, type FilmProps } from "./Film.js";
import { layout } from "./layout.js";

const EMPTY: FilmProps = {
  timeline: { projectId: "empty", fps: 30, width: 1080, height: 1920, duration: 1, shots: [], music: null },
  captions: true,
  music: null,
  musicVolume: 0.35,
  titleCard: true,
};

const Root: React.FC = () => (
  <Composition
    id="Film"
    component={Film}
    durationInFrames={30}
    fps={30}
    width={1080}
    height={1920}
    defaultProps={EMPTY}
    calculateMetadata={({ props }) => ({
      durationInFrames: layout(props.timeline).total,
      fps: props.timeline.fps,
      width: props.timeline.width,
      height: props.timeline.height,
    })}
  />
);

registerRoot(Root);
