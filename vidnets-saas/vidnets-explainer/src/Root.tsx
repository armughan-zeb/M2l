import './fonts.css';
import React from 'react';
import {Composition} from 'remotion';
import {Main, TOTAL_DURATION} from './Main';
import {TOTAL_DURATION_YP27, YoutubePolicies2027} from './YoutubePolicies2027';

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="VidnetsMaster"
        component={Main}
        durationInFrames={TOTAL_DURATION}
        fps={30}
        width={1920}
        height={1080}
      />
      <Composition
        id="YoutubePolicies2027"
        component={YoutubePolicies2027}
        durationInFrames={TOTAL_DURATION_YP27}
        fps={30}
        width={1920}
        height={1080}
      />
    </>
  );
};
