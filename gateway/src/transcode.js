'use strict';
// Optional ffmpeg "compat mode": repackage whatever the site serves (HLS, DASH,
// separate audio + video files, FLV, ...) into one stream the device can play:
// MPEG-TS for DLNA TVs, fragmented MP4 for Chromecast and browsers (neither of
// which plays a bare TS file). Tracks are copied when the container and the
// device allow it, so a Raspberry Pi can do it; only a codec that cannot be
// carried over is re-encoded. Input goes through the local relay, so the
// browser's Referer / Cookie still apply.

const { spawn, spawnSync, execFile } = require('node:child_process');
const log = require('./util/log');

// ffmpeg only ever talks to our own relay; a hostile manifest must not make it
// open files or other protocols.
const PROTOCOLS = 'http,tcp,crypto,data';
const START_TIMEOUT_MS = 30000;
const MAX_PROCS = 2; // TVs like to open a second connection before dropping the first

const CONTAINERS = {
  mpegts: {
    mime: 'video/mp2t',
    ext: 'ts',
    // VP9 / AV1 / Opus "work" in ffmpeg's TS muxer (exit code 0) but come out as
    // private data that no TV recognises.
    video: ['h264', 'hevc', 'mpeg2video'],
    audio: ['aac', 'mp3', 'mp2', 'ac3', 'eac3'],
  },
  mp4: {
    mime: 'video/mp4',
    ext: 'mp4',
    video: ['h264', 'hevc', 'vp9', 'av1'],
    audio: ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'flac'],
  },
};

const tools = new Map();
function toolAvailable(name, envVar) {
  if (!tools.has(name)) {
    const bin = process.env[envVar] || name;
    const r = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 8000 });
    tools.set(name, r.status === 0 ? bin : null);
  }
  return tools.get(name);
}
const ffmpegAvailable = () => Boolean(toolAvailable('ffmpeg', 'ANYCAST_FFMPEG'));
const ffprobeAvailable = () => Boolean(toolAvailable('ffprobe', 'ANYCAST_FFPROBE'));

const containerFor = (deviceType) => (deviceType === 'dlna' ? 'mpegts' : 'mp4');

function runProbe(input, timeout = 20000) {
  const args = ['-v', 'error', '-protocol_whitelist', PROTOCOLS, '-show_streams', '-show_programs', '-show_format', '-of', 'json', input];
  return new Promise((resolve) => {
    execFile(toolAvailable('ffprobe', 'ANYCAST_FFPROBE'), args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        if (err) log.info('ffmpeg', `ffprobe: ${err.message.split('\n').pop()}`);
        resolve(null);
      }
    });
  });
}

/** Best picture, and the sound that belongs to it (same HLS variant if possible). */
function pickStreams(info) {
  const streams = (info?.streams || []).filter((s) => !s.disposition?.attached_pic);
  const best = (list, value) => list.reduce((a, b) => (a && value(a) >= value(b) ? a : b), null);
  const video = best(streams.filter((s) => s.codec_type === 'video'), (s) => (s.height || 0) * 1e6 + Number(s.bit_rate || 0) / 1e3);
  const sounds = streams.filter((s) => s.codec_type === 'audio');
  const siblings = (info?.programs || []).find((p) => video && p.streams?.some((s) => s.index === video.index))?.streams || [];
  const audio = sounds.find((s) => siblings.some((x) => x.index === s.index)) || best(sounds, (s) => s.channels || 0);
  return { video, audio };
}

/**
 * Look at the input(s) and decide what to do with each track.
 * @returns {Promise<{video:object|null, audio:object|null, duration:number|null, encodesVideo:boolean}|null>}
 *          null when ffprobe finds nothing playable
 */
async function planTracks(inputs, container, { reencode = false } = {}) {
  const spec = CONTAINERS[container];
  const track = (input, s, type) =>
    s && {
      input,
      index: s.index,
      codec: s.codec_name,
      copy: spec[type].includes(s.codec_name) && !(type === 'video' && reencode && s.codec_name !== 'h264'),
    };
  if (!ffprobeAvailable()) return { video: null, audio: null, duration: null, encodesVideo: false };
  const infos = await Promise.all(inputs.map((i) => runProbe(i)));
  const main = pickStreams(infos[0]);
  const video = track(0, main.video, 'video');
  const audio = inputs.length > 1 ? track(1, pickStreams(infos[1]).audio, 'audio') : track(0, main.audio, 'audio');
  if (!video && !audio) return null;
  const duration = Number(infos[0]?.format?.duration) || null;
  return { video: video || null, audio: audio || null, duration, encodesVideo: Boolean(video && !video.copy) };
}

function buildArgs({ inputs, startAt = 0, container = 'mpegts', tracks = null }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  for (const input of inputs) {
    if (startAt > 0) args.push('-ss', String(startAt));
    args.push('-protocol_whitelist', PROTOCOLS);
    args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '4');
    args.push('-i', input);
  }
  const { video, audio } = tracks || {};
  if (video || audio) {
    if (video) args.push('-map', `${video.input}:${video.index}`);
    if (audio) args.push('-map', `${audio.input}:${audio.index}`);
  } else if (inputs.length > 1) args.push('-map', '0:v:0', '-map', '1:a:0');
  else args.push('-map', '0:v:0?', '-map', '0:a:0?');

  if (video && !video.copy) {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-maxrate', '8M', '-bufsize', '16M');
    args.push('-pix_fmt', 'yuv420p', '-vf', "scale='min(1920,iw)':-2", '-force_key_frames', 'expr:gte(t,n_forced*2)');
  } else {
    args.push('-c:v', 'copy');
    if (video?.codec === 'hevc' && container === 'mp4') args.push('-tag:v', 'hvc1');
  }
  if (audio && !audio.copy) args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
  else args.push('-c:a', 'copy');
  // Timestamps restart at 0 after a seek; the session adds the offset itself.
  args.push('-sn', '-dn', '-avoid_negative_ts', 'make_zero');
  if (container === 'mp4') args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4');
  else args.push('-muxdelay', '0', '-f', 'mpegts');
  args.push('pipe:1');
  return args;
}

/**
 * Serve /t/<sessionId>/stream.<ext>
 * @param {{inputs:string[], container:string, tracks:object, stats:object, procs:Set}} job
 */
function serveTranscode(req, res, job, startAt = 0) {
  const spec = CONTAINERS[job.container];
  const headers = {
    'Content-Type': spec.mime,
    'Cache-Control': 'no-cache',
    Connection: 'close',
    'Access-Control-Allow-Origin': '*',
    'transferMode.dlna.org': 'Streaming',
    'contentFeatures.dlna.org':
      'DLNA.ORG_OP=00;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000',
  };
  // Raw stream without chunked encoding: several TVs mis-handle chunked TS.
  res.useChunkedEncodingByDefault = false;
  res.chunkedEncoding = false;
  job.stats.requests++;
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    return res.end();
  }

  const args = buildArgs({ inputs: job.inputs, startAt, container: job.container, tracks: job.tracks });
  log.info('ffmpeg', `${job.tracks?.encodesVideo ? 're-encode' : 'remux'} to ${job.container} (${job.inputs.length} input(s), ss=${startAt})`);
  const proc = spawn(toolAvailable('ffmpeg', 'ANYCAST_FFMPEG'), args, { stdio: ['ignore', 'pipe', 'pipe'] });
  job.procs.add(proc);
  if (job.procs.size > MAX_PROCS) job.procs.values().next().value.kill('SIGKILL');

  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-2000);
  });
  // Answer only once there is something to play: "200 OK" followed by nothing
  // leaves the TV spinning, an error lets it (and the watchdog) react.
  const fail = (why) => {
    job.stats.lastError = why;
    if (res.headersSent) return res.end();
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('ffmpeg produced no output');
  };
  const timer = setTimeout(() => proc.kill('SIGKILL'), START_TIMEOUT_MS);
  proc.stdout.once('data', () => {
    clearTimeout(timer);
    if (!res.headersSent) res.writeHead(200, headers);
  });
  proc.stdout.on('data', (d) => {
    job.stats.mediaBytes += d.length;
  });
  proc.stdout.pipe(res, { end: false });
  proc.on('close', (code, signal) => {
    clearTimeout(timer);
    job.procs.delete(proc);
    const why = stderr.trim().split('\n').pop();
    if (code) log.warn('ffmpeg', `exited ${code}: ${why}`);
    if (!res.headersSent) fail(why || `ffmpeg ${signal || code}`);
    else res.end();
  });
  proc.on('error', (err) => {
    log.warn('ffmpeg', err.message);
    fail(err.message);
  });
  res.on('close', () => {
    if (proc.exitCode === null) proc.kill('SIGKILL');
  });
  return undefined;
}

function createJob(inputs, container, tracks) {
  return { inputs, container, tracks, stats: { requests: 0, mediaBytes: 0, lastStatus: null, lastError: null }, procs: new Set() };
}

function stopJob(job) {
  for (const p of job?.procs || []) p.kill('SIGKILL');
}

module.exports = {
  CONTAINERS,
  containerFor,
  ffmpegAvailable,
  planTracks,
  pickStreams,
  buildArgs,
  serveTranscode,
  createJob,
  stopJob,
};
