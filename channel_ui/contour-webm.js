import {withActivity} from '/activity.js';
// WebM subset for the app's constant-rate, single VP8 track, using EBML elements
// from https://www.matroska.org/technical/elements.html.
const encoderText = new TextEncoder();
const tickUs = 100; // Cluster-relative times use signed 16-bit ticks.
const bytes = (...values) => Uint8Array.from(values);

function integer(value, width = Math.max(1, Math.ceil(Math.log2(value + 1) / 8))) {
  return Uint8Array.from({length: width}, (_, i) => Math.floor(value / 256 ** (width - i - 1)) % 256);
}

function element(id, ...parts) {
  const size = parts.reduce((total, part) => total + (part.size ?? part.byteLength), 0);
  let width = 1;
  while (size >= 2 ** (7 * width) - 1) width++;
  return new Blob([integer(id), integer(size + 2 ** (7 * width), width), ...parts]);
}

const number = (id, value) => element(id, integer(value));
const string = (id, value) => element(id, encoderText.encode(value));

function webm(frames, config, durationMs) {
  const duration = new DataView(new ArrayBuffer(8));
  duration.setFloat64(0, durationMs * 1000 / tickUs);
  const header = element(0x1a45dfa3, number(0x4286, 1), number(0x42f7, 1), number(0x42f2, 4),
    number(0x42f3, 8), string(0x4282, 'webm'), number(0x4287, 2), number(0x4285, 2));
  const info = element(0x1549a966, number(0x2ad7b1, tickUs * 1000), element(0x4489, duration),
    string(0x4d80, 'FlowForm'), string(0x5741, 'FlowForm'));
  const tracks = element(0x1654ae6b, element(0xae, number(0xd7, 1), number(0x73c5, 1), number(0x83, 1),
    number(0x9c, 0), number(0x23e383, Math.round(1e9 / config.framerate)), string(0x86, 'V_VP8'),
    element(0xe0, number(0xb0, config.width), number(0xba, config.height))));
  const clusters = [], cuePoints = [];
  let offset = info.size + tracks.size;
  let blocks = [], start = 0;
  function finishCluster() {
    if (!blocks.length) return;
    const cluster = element(0x1f43b675, number(0xe7, start), ...blocks);
    cuePoints.push(element(0xbb, number(0xb3, start), element(0xb7, number(0xf7, 1), number(0xf1, offset))));
    clusters.push(cluster);
    offset += cluster.size;
    blocks = [];
  }
  for (const frame of frames) {
    const time = Math.round(frame.timestamp / tickUs);
    if (frame.key) {
      finishCluster();
      start = time;
    }
    const relative = time - start;
    if (relative < 0 || relative > 32767) throw new Error('영상 시간 정보를 쓸 수 없습니다.');
    blocks.push(element(0xa3, bytes(0x81, relative >> 8, relative & 255, frame.key ? 0x80 : 0), frame.data));
  }
  finishCluster();
  return new Blob([header, element(0x18538067, info, tracks, ...clusters, element(0x1c53bb6b, ...cuePoints))],
    {type: 'video/webm'});
}

export const webmAvailable = () => typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';

export function sweepPlan(seconds, fps = 24, bounce = false) {
  const duration = Math.min(30, Math.max(1, Number(seconds) || 6));
  const total = Math.max(2, Math.round(duration * fps));
  const stepMs = 1000 / fps;
  const fractions = Array.from({length: total}, (_, i) => {
    const t = i / (total - 1);
    return bounce ? 1 - Math.abs(2 * t - 1) : t;
  });
  return {fps, stepMs, samples: Array.from({length: total}, (_, i) => i), fractions};
}

export function encodeWebm(...args) {
  return withActivity('영상을 만드는 중', (activity) => encodeWebmFrames(...args, activity), {delay: 200});
}

async function encodeWebmFrames(canvas, plan, render, signal, activity) {
  const config = {codec: 'vp8', width: canvas.width, height: canvas.height, framerate: plan.fps,
    bitrate: 2_500_000, hardwareAcceleration: 'prefer-software'};
  if (!(await VideoEncoder.isConfigSupported(config)).supported) {
    throw new Error('이 환경에서 WebM 인코딩을 지원하지 않습니다. 최신 Chrome 또는 Edge에서 열어 주세요.');
  }
  signal.throwIfAborted();
  let failure;
  const frames = [];
  const encoder = new VideoEncoder({
    output(chunk) {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      frames.push({data, timestamp: chunk.timestamp, key: chunk.type === 'key'});
    },
    error(error) { failure = error; },
  });
  const cancel = () => { if (encoder.state !== 'closed') encoder.close(); };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    encoder.configure(config);
    const keyInterval = Math.max(1, Math.round(plan.fps));
    for (const [slot, index] of plan.samples.entries()) {
      signal.throwIfAborted();
      if (failure) throw failure;
      await render(index, slot);
      activity?.progress((slot + 1) / plan.samples.length);
      signal.throwIfAborted();
      const timestamp = Math.round(slot * plan.stepMs * 1000);
      const end = Math.round((slot + 1) * plan.stepMs * 1000);
      const frame = new VideoFrame(canvas, {timestamp, duration: end - timestamp});
      try {
        encoder.encode(frame, {keyFrame: slot % keyInterval === 0});
      } finally {
        frame.close();
      }
      if (encoder.encodeQueueSize >= 4) await encoder.flush();
    }
    await encoder.flush();
    if (failure) throw failure;
    if (frames.length !== plan.samples.length) throw new Error('일부 영상 장면을 인코딩하지 못했습니다.');
    return webm(frames, config, plan.samples.length * plan.stepMs);
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}
