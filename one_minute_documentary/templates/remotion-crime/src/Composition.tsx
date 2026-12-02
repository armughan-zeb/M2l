import React from "react";
import { AbsoluteFill, Audio, staticFile, useVideoConfig } from "remotion";

// Neutral investigative Remotion toolchain placeholder only.
// Live jobs synthesize a non-repeating Composition procedurally per video via `lib/documentaryEditor.js`.
export const Documentary60: React.FC = () => {
  const { durationInFrames } = useVideoConfig();
  return (
    <AbsoluteFill style={{ background: "#08090C", justifyContent: "center", alignItems: "center", color: "#F3F4F6", fontFamily: "Inter, sans-serif" }}>
      <Audio src={staticFile("audio/voiceover.mp3")} />
      <div style={{ fontSize: 30, letterSpacing: 5, opacity: 0.5 }}>{`INVESTIGATIVE DOC (${durationInFrames}F)`}</div>
    </AbsoluteFill>
  );
};
