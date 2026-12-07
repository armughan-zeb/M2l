import React from "react";
import { AbsoluteFill, Audio, staticFile, useVideoConfig } from "remotion";

// Neutral Remotion toolchain placeholder only.
// Production jobs synthesize a unique, zero-template Composition dynamically
// per video via `lib/documentaryEditor.js` (no cloned palettes or news-chyron templates).
export const Documentary60: React.FC = () => {
  const { durationInFrames } = useVideoConfig();
  return (
    <AbsoluteFill style={{ background: "#0A0B0D", justifyContent: "center", alignItems: "center", color: "#F5F5F0", fontFamily: "Inter, sans-serif" }}>
      <Audio src={staticFile("audio/voiceover.mp3")} />
      <div style={{ fontSize: 32, letterSpacing: 4, opacity: 0.5 }}>{`DOCUMENTARY (${durationInFrames}F)`}</div>
    </AbsoluteFill>
  );
};
