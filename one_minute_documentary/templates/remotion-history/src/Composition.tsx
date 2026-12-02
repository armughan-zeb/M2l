import React from "react";
import { AbsoluteFill, Audio, staticFile, useVideoConfig } from "remotion";

// Neutral archival Remotion toolchain placeholder only.
// Live jobs synthesize a non-repeating Composition procedurally per video via `lib/documentaryEditor.js`.
export const Documentary60: React.FC = () => {
  const { durationInFrames } = useVideoConfig();
  return (
    <AbsoluteFill style={{ background: "#110E0A", justifyContent: "center", alignItems: "center", color: "#F5EFE6", fontFamily: "Georgia, serif" }}>
      <Audio src={staticFile("audio/voiceover.mp3")} />
      <div style={{ fontSize: 30, letterSpacing: 4, opacity: 0.5 }}>{`ARCHIVAL DOC (${durationInFrames}F)`}</div>
    </AbsoluteFill>
  );
};
