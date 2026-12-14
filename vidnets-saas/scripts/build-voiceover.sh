#!/bin/bash
set -e
cd ~/workspace/custom-skills/vidnets-saas/vidnets-explainer/public/presenter
SRC1=$(ls media-generation-master-1-hook-0-*.mp4 | head -1)
SRC2=$(ls media-generation-master-2-script-0-*.mp4 | head -1)
SRC3=$(ls media-generation-master-3-styles-0-*.mp4 | head -1)
SRC4=$(ls media-generation-master-4-pipeline-0-*.mp4 | head -1)
SRC5=$(ls media-generation-master-5-beat-0-*.mp4 | head -1)
SRC6=$(ls media-generation-master-6-cta-0-*.mp4 | head -1)
# Trimmed presenter video (kept for on-screen use, audio kept but muted in comp)
ffmpeg -y -v error -ss 0.15 -to 6.90 -i "$SRC1" -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 160k master-1-hook.mp4
ffmpeg -y -v error -ss 0 -to 8.10 -i "$SRC4" -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 160k master-4-pipeline.mp4
ffmpeg -y -v error -ss 0.60 -to 5.10 -i "$SRC6" -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 160k master-6-cta.mp4
# Audio-only trims as WAV (single source of truth for the voiceover)
ffmpeg -y -v error -ss 0.15 -to 6.90 -i "$SRC1" -vn -ar 44100 -ac 2 master-1-hook-a.wav
ffmpeg -y -v error -ss 0 -to 6.90 -i "$SRC2" -vn -ar 44100 -ac 2 master-2-script-a.wav
ffmpeg -y -v error -ss 2.54 -to 8.55 -i "$SRC3" -vn -ar 44100 -ac 2 master-3-styles-a.wav
ffmpeg -y -v error -ss 0 -to 8.10 -i "$SRC4" -vn -ar 44100 -ac 2 master-4-pipeline-a.wav
ffmpeg -y -v error -ss 0.60 -to 5.10 -i "$SRC6" -vn -ar 44100 -ac 2 master-6-cta-a.wav
# Chunk 5: splice out the three spoken "pause" fillers, keep the four sentences
ffmpeg -y -v error -ss 0 -to 2.75 -i "$SRC5" -vn -ar 44100 -ac 2 master-5-seg0.wav
ffmpeg -y -v error -ss 3.95 -to 5.40 -i "$SRC5" -vn -ar 44100 -ac 2 master-5-seg1.wav
ffmpeg -y -v error -ss 6.70 -to 7.40 -i "$SRC5" -vn -ar 44100 -ac 2 master-5-seg2.wav
ffmpeg -y -v error -ss 8.60 -to 9.45 -i "$SRC5" -vn -ar 44100 -ac 2 master-5-seg3.wav
printf "file 'master-5-seg0.wav'\nfile 'master-5-seg1.wav'\nfile 'master-5-seg2.wav'\nfile 'master-5-seg3.wav'\n" > master-5-list.txt
ffmpeg -y -v error -f concat -safe 0 -i master-5-list.txt -ar 44100 -ac 2 master-5-beat-a.wav
# 0.35s silence gaps between chunks, then one continuous voiceover
ffmpeg -y -v error -f lavfi -i anullsrc=r=44100:cl=stereo -t 0.35 silence.wav
printf "file 'master-1-hook-a.wav'\nfile 'silence.wav'\nfile 'master-2-script-a.wav'\nfile 'silence.wav'\nfile 'master-3-styles-a.wav'\nfile 'silence.wav'\nfile 'master-4-pipeline-a.wav'\nfile 'silence.wav'\nfile 'master-5-beat-a.wav'\nfile 'silence.wav'\nfile 'master-6-cta-a.wav'\n" > vo-list-wav.txt
ffmpeg -y -v error -f concat -safe 0 -i vo-list-wav.txt -c:a libmp3lame -b:a 160k ../audio/voiceover-master.mp3
echo "VOICEOVER:"; ffprobe -v error -show_entries format=duration -of csv=p=0 ../audio/voiceover-master.mp3
for f in master-1-hook.mp4 master-4-pipeline.mp4 master-6-cta.mp4 master-1-hook-a.wav master-2-script-a.wav master-3-styles-a.wav master-4-pipeline-a.wav master-5-beat-a.wav master-6-cta-a.wav; do
  echo "$f: $(ffprobe -v error -show_entries format=duration -of csv=p=0 $f)"
done
