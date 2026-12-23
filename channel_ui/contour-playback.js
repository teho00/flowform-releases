const MAX_FPS = 30;
export const MAX_PLAYBACK_SECONDS = 60;
export const MIN_CUSTOM_FPS = 0.5;
export const MAX_CUSTOM_FPS = 60;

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

// Custom playback timeline generated from independent duration and FPS inputs.
// Automatically interpolates when the requested frame count exceeds saved scenes or when forced.
export function customPlaybackPlan(frames, seconds, fps, uniform = false, forceInterpolate = false) {
  if (!Array.isArray(frames) || frames.length < 2) return null;
  const dur = Number(seconds);
  const rate = Number(fps);
  if (!Number.isFinite(dur) || dur < 1 || dur > MAX_PLAYBACK_SECONDS) return null;
  if (!Number.isFinite(rate) || rate < MIN_CUSTOM_FPS || rate > MAX_CUSTOM_FPS) return null;
  const start = Number(frames[0].time);
  const span = Number(frames.at(-1).time) - start;
  const count = Math.max(2, Math.round(dur * rate));
  const stepMs = dur * 1000 / count;
  const actualFps = count / dur;
  const interpolated = Boolean(forceInterpolate) || count > frames.length;
  let slots, samples;
  if (interpolated) {
    slots = Array.from({length: count}, (_, slot) => {
      const pos = slot / (count - 1);
      const {from, to, mix} = blendPosition(frames, pos, uniform);
      if (mix <= 1e-6) return {from, to: from, mix: 0, time: Number(frames[from].time)};
      if (mix >= 1 - 1e-6) return {from: to, to, mix: 0, time: Number(frames[to].time)};
      const t0 = Number(frames[from].time), t1 = Number(frames[to].time);
      return {from, to, mix, time: t0 + (t1 - t0) * mix};
    });
    samples = Array.from({length: count}, (_, i) => i);
  } else {
    let index = 0;
    const picked = Array.from({length: count}, (_, slot) => {
      if (uniform) return Math.round(slot * (frames.length - 1) / (count - 1));
      const time = start + span * slot / (count - 1);
      while (index + 1 < frames.length &&
             Math.abs(Number(frames[index + 1].time) - time) <= Math.abs(Number(frames[index].time) - time)) index++;
      return index;
    });
    samples = picked;
    slots = picked.map(i => ({from: i, to: i, mix: 0, time: Number(frames[i].time)}));
  }
  return {samples, slots, stepMs, fps: actualFps, seconds: dur, span, count, interpolated, uniform};
}

// Scene interpolation is for viewing only: a frame between two saved scenes is a linear mix of their
// values, not a solver result, and is marked interpolated so every label can say so.

// The two saved scenes around a playback position (0..1) and how far it is from the first to the second.
export function blendPosition(frames, position, uniform = false) {
  const last = frames.length - 1;
  const at = Math.max(0, Math.min(1, position));
  if (uniform) {
    const from = Math.min(last - 1, Math.floor(at * last));
    return {from, to: from + 1, mix: at * last - from};
  }
  const start = Number(frames[0].time);
  const time = start + (Number(frames[last].time) - start) * at;
  let from = 0;
  while (from < last - 1 && Number(frames[from + 1].time) <= time) from++;
  const t0 = Number(frames[from].time), t1 = Number(frames[from + 1].time);
  return {from, to: from + 1, mix: t1 > t0 ? Math.max(0, Math.min(1, (time - t0) / (t1 - t0))) : 0};
}

export function blendScenes(a, b, mix) {
  const near = mix < 0.5 ? a : b;
  // Different polygons cannot be mixed: show the nearer saved scene as it is.
  if (a.pointsF32 !== b.pointsF32 || a.polyIndices !== b.polyIndices || a.valuesF32.length !== b.valuesF32.length) return near;
  const lerp = (x, y) => x + (y - x) * mix;
  const valuesF32 = new Float32Array(a.valuesF32.length);
  for (let i = 0; i < valuesF32.length; i++) valuesF32[i] = lerp(a.valuesF32[i], b.valuesF32[i]);
  const u = a.vectors, v = b.vectors;
  const vectors = u && v && u.origins_mm.length === v.origins_mm.length
    && u.origins_mm.every((origin, i) => origin.every((x, k) => x === v.origins_mm[i][k]))
    ? {...near.vectors, velocities_m_s: u.velocities_m_s.map((row, i) => row.map((x, k) => lerp(x, v.velocities_m_s[i][k]))),
      p98_speed_m_s: lerp(u.p98_speed_m_s, v.p98_speed_m_s), max_speed_m_s: lerp(u.max_speed_m_s, v.max_speed_m_s)}
    : near.vectors;
  return {...near, valuesF32, vectors, interpolated: true,
    time_directory: String(lerp(Number(a.time_directory), Number(b.time_directory)))};
}
