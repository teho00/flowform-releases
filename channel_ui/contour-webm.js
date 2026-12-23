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
export const WEBM_BITRATE = 2_500_000;
export const VIDEO_PRESETS = {
  hd: {label: 'HD', maxWidth: 1280, maxHeight: 720, bitrate: 3_000_000},
  fhd: {label: 'Full HD', maxWidth: 1920, maxHeight: 1080, bitrate: 6_000_000},
};
export const estimateWebmBytes = (seconds, quality = 'hd') => {
  const bitrate = VIDEO_PRESETS[quality]?.bitrate ?? WEBM_BITRATE;
  return Math.max(0, Number(seconds) || 0) * (bitrate / 8);
};
export const estimateVideoBytes = estimateWebmBytes;

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const u16be = (v) => Uint8Array.of((v >>> 8) & 0xff, v & 0xff);
const u32be = (v) => Uint8Array.of((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
const fourcc = (s) => encoderText.encode(s);
const mp4Box = (type, ...parts) => {
  const payload = concatBytes(...parts);
  return concatBytes(u32be(8 + payload.byteLength), fourcc(type), payload);
};
const mp4FullBox = (type, version, flags, ...parts) => mp4Box(type, u32be(((version & 0xff) << 24) | (flags & 0xffffff)), ...parts);
const IDENTITY_MATRIX = concatBytes(
  u32be(0x00010000), u32be(0), u32be(0),
  u32be(0), u32be(0x00010000), u32be(0),
  u32be(0), u32be(0), u32be(0x40000000),
);
const toUint8 = (input) => input instanceof Uint8Array
  ? input
  : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);

// Minimal single-track ISO BMFF (H.264 / avc1) muxer with faststart (moov before mdat).
export function muxMp4(frames, config, avcC, durationMs) {
  if (!frames?.length) throw new Error('MP4로 저장할 영상 장면이 없습니다.');
  const avcCBytes = toUint8(avcC);
  if (!avcCBytes.byteLength) throw new Error('MP4 코덱 헤더(avcC)가 없습니다.');
  const timescale = 90000;
  const dts = frames.map((frame) => Math.max(0, Math.round((frame.timestamp || 0) * timescale / 1e6)));
  const fallbackEnd = Math.max(1, Math.round(durationMs * timescale / 1000));
  const deltas = frames.map((_, i) => i + 1 < frames.length
    ? Math.max(1, dts[i + 1] - dts[i])
    : Math.max(1, fallbackEnd - dts[i]));
  const totalDur = deltas.reduce((sum, d) => sum + d, 0);

  const sttsEntries = [];
  for (const delta of deltas) {
    const last = sttsEntries.at(-1);
    if (last && last[1] === delta) last[0]++;
    else sttsEntries.push([1, delta]);
  }
  const stts = mp4FullBox('stts', 0, 0, u32be(sttsEntries.length),
    ...sttsEntries.flatMap(([count, delta]) => [u32be(count), u32be(delta)]));
  const keyIndices = frames.flatMap((frame, i) => frame.key ? [i + 1] : []);
  if (!keyIndices.length) keyIndices.push(1);
  const stss = mp4FullBox('stss', 0, 0, u32be(keyIndices.length), ...keyIndices.map(u32be));
  const stsc = mp4FullBox('stsc', 0, 0, u32be(1), u32be(1), u32be(frames.length), u32be(1));
  const stsz = mp4FullBox('stsz', 0, 0, u32be(0), u32be(frames.length), ...frames.map((f) => u32be(f.data.byteLength)));

  const avc1 = mp4Box('avc1',
    new Uint8Array(6), u16be(1),
    new Uint8Array(16),
    u16be(config.width), u16be(config.height),
    u32be(0x00480000), u32be(0x00480000),
    u32be(0),
    u16be(1),
    new Uint8Array(32),
    u16be(0x0018), u16be(0xffff),
    mp4Box('avcC', avcCBytes),
  );
  const stsd = mp4FullBox('stsd', 0, 0, u32be(1), avc1);
  const dref = mp4FullBox('dref', 0, 0, u32be(1), mp4FullBox('url ', 0, 1));
  const dinf = mp4Box('dinf', dref);
  const vmhd = mp4FullBox('vmhd', 0, 1, u16be(0), new Uint8Array(6));
  const hdlr = mp4FullBox('hdlr', 0, 0, u32be(0), fourcc('vide'), new Uint8Array(12), encoderText.encode('VideoHandler\0'));
  const mdhd = mp4FullBox('mdhd', 0, 0, u32be(0), u32be(0), u32be(timescale), u32be(totalDur), u16be(0x55c4), u16be(0));
  const tkhd = mp4FullBox('tkhd', 0, 3, u32be(0), u32be(0), u32be(1), u32be(0), u32be(totalDur),
    new Uint8Array(8), u16be(0), u16be(0), u16be(0), u16be(0), IDENTITY_MATRIX,
    u32be((config.width & 0xffff) << 16), u32be((config.height & 0xffff) << 16));
  const mvhd = mp4FullBox('mvhd', 0, 0, u32be(0), u32be(0), u32be(timescale), u32be(totalDur),
    u32be(0x00010000), u16be(0x0100), new Uint8Array(10), IDENTITY_MATRIX, new Uint8Array(24), u32be(2));

  const ftyp = mp4Box('ftyp', fourcc('isom'), u32be(0x200), fourcc('isom'), fourcc('iso2'), fourcc('avc1'), fourcc('mp41'));
  const buildMoov = (chunkOffset) => {
    const stco = mp4FullBox('stco', 0, 0, u32be(1), u32be(chunkOffset));
    const stbl = mp4Box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const minf = mp4Box('minf', vmhd, dinf, stbl);
    const mdia = mp4Box('mdia', mdhd, hdlr, minf);
    const trak = mp4Box('trak', tkhd, mdia);
    return mp4Box('moov', mvhd, trak);
  };
  const moovSize = buildMoov(0).byteLength;
  const moov = buildMoov(ftyp.byteLength + moovSize + 8);
  const mdatPayloadSize = frames.reduce((sum, f) => sum + f.data.byteLength, 0);
  const mdatHeader = concatBytes(u32be(8 + mdatPayloadSize), fourcc('mdat'));
  return new Blob([ftyp, moov, mdatHeader, ...frames.map((f) => f.data)], {type: 'video/mp4'});
}

async function pickMp4Config(width, height, fps, bitrate) {
  if (!webmAvailable()) return null;
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  const codecs = macroblocks > 8704 || fps > 60
    ? ['avc1.640033', 'avc1.4d0033', 'avc1.42e033', 'avc1.64002a', 'avc1.4d002a', 'avc1.42e01f']
    : ['avc1.64002a', 'avc1.4d002a', 'avc1.42e01f', 'avc1.640033', 'avc1.4d0033', 'avc1.42e033'];
  for (const hardwareAcceleration of ['no-preference', 'prefer-software']) {
    for (const codec of codecs) {
      const config = {codec, width, height, framerate: fps, bitrate, hardwareAcceleration, avc: {format: 'avc'}};
      try {
        const result = await VideoEncoder.isConfigSupported(config);
        if (result?.supported) return config;
      } catch {}
    }
  }
  return null;
}

let cachedMp4Codec;
export async function mp4Available() {
  if (cachedMp4Codec !== undefined) return cachedMp4Codec;
  const cfg = await pickMp4Config(1280, 720, 30, VIDEO_PRESETS.hd.bitrate);
  cachedMp4Codec = cfg ? cfg.codec : null;
  return cachedMp4Codec;
}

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

export function encodeVideo(canvas, plan, render, signal, options = {}) {
  const format = options.format === 'mp4' ? 'mp4' : 'webm';
  const label = format === 'mp4' ? 'MP4 영상을 만드는 중' : '영상을 만드는 중';
  return withActivity(label, (activity) => encodeVideoFrames(canvas, plan, render, signal, options, activity), {delay: 200});
}

export function encodeWebm(canvas, plan, render, signal, options = {}) {
  return encodeVideo(canvas, plan, render, signal, {...options, format: 'webm'});
}

async function encodeVideoFrames(canvas, plan, render, signal, options, activity) {
  const format = options?.format === 'mp4' ? 'mp4' : 'webm';
  const bitrate = options?.bitrate ?? WEBM_BITRATE;
  let config;
  if (format === 'mp4') {
    config = await pickMp4Config(canvas.width, canvas.height, plan.fps, bitrate);
    if (!config) {
      throw new Error('이 환경에서 H.264 MP4 인코딩을 지원하지 않습니다. WebM (VP8)으로 저장해 주세요.');
    }
  } else {
    config = {codec: 'vp8', width: canvas.width, height: canvas.height, framerate: plan.fps,
      bitrate, hardwareAcceleration: 'prefer-software'};
    if (!(await VideoEncoder.isConfigSupported(config)).supported) {
      throw new Error('이 환경에서 WebM 인코딩을 지원하지 않습니다. 최신 Chrome 또는 Edge에서 열어 주세요.');
    }
  }
  signal.throwIfAborted();
  let failure;
  let avcC = null;
  const frames = [];
  const encoder = new VideoEncoder({
    output(chunk, meta) {
      if (!avcC && meta?.decoderConfig?.description) {
        avcC = toUint8(meta.decoderConfig.description).slice();
      }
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
    const totalMs = plan.samples.length * plan.stepMs;
    if (format === 'mp4') {
      if (!avcC) throw new Error('이 환경에서 H.264 MP4 헤더를 만들 수 없습니다. WebM (VP8)으로 저장해 주세요.');
      return muxMp4(frames, config, avcC, totalMs);
    }
    return webm(frames, config, totalMs);
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}
