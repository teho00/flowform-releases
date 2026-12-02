const MAX_FPS = 30;
export const MAX_PLAYBACK_SECONDS = 60;

export function playbackPlan(frames, seconds, uniform = false) {
  const start = Number(frames[0].time);
  const span = Number(frames.at(-1).time) - start;
  const count = Math.min(frames.length, Math.floor(seconds * MAX_FPS));
  const stepMs = seconds * 1000 / count;
  let index = 0;
  const samples = Array.from({length: count}, (_, slot) => {
    if (uniform) return Math.round(slot * (frames.length - 1) / (count - 1));
    const time = start + span * slot / (count - 1);
    while (index + 1 < frames.length &&
           Math.abs(Number(frames[index + 1].time) - time) <= Math.abs(Number(frames[index].time) - time)) index++;
    return index;
  });
  return {samples, stepMs, fps: count / seconds, span};
}
