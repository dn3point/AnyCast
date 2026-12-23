'use strict';
// Cast planner + session manager.
//
// For every cast we start with the cheapest delivery that should work:
//   direct    – the TV fetches the original URL itself (zero load on the gateway)
//   proxy     – the TV fetches through the relay (adds Referer/Cookie, CORS,
//               rewrites manifests, strips fake image headers)
//   transcode – ffmpeg repackages everything into one stream (separate audio /
//               video files, DASH or formats the TV does not support)
//
// "The TV accepted the command" is not "the TV is playing": a TV answers 200 to
// SetAVTransportURI and only then finds out it cannot fetch or decode the
// stream. So after loading we watch what the device reports and what it really
// downloaded, and move on to the next delivery when it did not start.

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');
const log = require('./util/log');
const { request, peek, TV_UA } = require('./util/http-client');
const { detectKind, mimeFor, looksLikeSegment } = require('./media');
const { probe, probeAs, isHttpUrl, NOT_VIDEO } = require('./extract');
const { isPrivateHostUrl } = require('./util/net-guard');
const transcode = require('./transcode');
const { GENERIC_TYPES } = require('./proxy/relay');

const { ffmpegAvailable } = transcode;

const WATCH_DEFAULTS = { intervalMs: 1000, graceMs: 5000, timeoutMs: 25000 };
const SESSION_IDLE_MS = 6 * 60 * 60 * 1000;

class CastError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Choose the local IPv4 address on the same subnet as `host` (what the TV can reach). */
function localAddressFor(host, fallback) {
  if (!host) return fallback;
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return '127.0.0.1';
  const toInt = (ip) => ip.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return fallback;
  const target = toInt(host);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const mask = toInt(a.netmask);
      if ((toInt(a.address) & mask) === (target & mask)) return a.address;
    }
  }
  return fallback;
}

/**
 * Which of our addresses does traffic to `host` leave from? Ask the routing table
 * (connecting a UDP socket sends nothing); this also works across subnets.
 */
function routeTo(host) {
  return new Promise((resolve) => {
    if (!host) return resolve(null);
    const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    const done = (address) => {
      sock.close();
      resolve(address && !/^(?:0\.0\.0\.0|::)$/.test(address) ? address : null);
    };
    sock.once('error', () => done(null));
    sock.connect(9, host, () => done(sock.address().address));
    return undefined;
  });
}

/** "10.0.0.2", "10.0.0.2:80", "fd00::1" -> authority part of a URL. */
function authority(host, port) {
  if (net.isIPv6(host)) return `[${host}]:${port}`;
  return /:\d+$/.test(host) ? host : `${host}:${port}`;
}

/**
 * Can a "dumb" client (no cookies / Referer) fetch this media, and does it get
 * the same thing we did? Sites also turn such clients away with a 200 and a web
 * page or a placeholder clip.
 * @param {boolean} [o.needCors]   the player is a web page (Chromecast, /tv)
 * @param {boolean} [o.plainHttp]  the player may not speak (current) TLS, and trusts Content-Type
 */
async function probeDirect(media, { needCors = false, plainHttp = false, timeout = 6000 } = {}) {
  const { publicOnly = false } = media;
  const headers = { 'user-agent': TV_UA };
  if (needCors) headers.origin = 'http://anycast-receiver.local';
  const reachable = (url) => !plainHttp || url.startsWith('http:');
  const okResp = (p) => p.ok && reachable(p.finalUrl) && (!needCors || p.headers?.['access-control-allow-origin']);
  try {
    if (!reachable(media.url)) return false;
    const top = await probe(media.url, headers, { timeout, publicOnly });
    if (!okResp(top) || top.kind !== media.kind) return false;
    if (media.kind === 'progressive' && (media.length || 0) !== (top.length || 0)) return false;
    // "octet-stream": the relay can say what it is, the origin does not.
    if (media.kind === 'progressive' && plainHttp && GENERIC_TYPES.test(top.headers['content-type'] || '')) return false;
    if (media.kind !== 'hls') return true;
    let info = top.hls;
    if (info.isMaster && info.variants[0]) {
      const v = await probe(info.variants[0].url, headers, { timeout, publicOnly });
      if (!okResp(v) || !v.hls) return false;
      info = v.hls;
    }
    const checks = [
      [info.keys[0], (head) => head.length > 0 && (!info.encrypted || info.fmp4 || head.length === 16)],
      // Segments disguised as PNG/JPEG play in web players but not on TVs; the
      // relay strips the fake header, so they must not go direct.
      [info.segments[0], (head) => (info.encrypted ? head.length > 0 : looksLikeSegment(head))],
    ];
    for (const [url, good] of checks) {
      if (!url) continue;
      if (!reachable(url) || !(await probeBytes(url, headers, timeout, { needCors, publicOnly, good }))) return false;
    }
    return true;
  } catch (err) {
    log.debug('cast', `direct probe failed: ${err.message}`);
    return false;
  }
}

/** Do the first bytes of `url` pass `good`? An error page with status 200 does not. */
async function probeBytes(url, headers, timeout, { needCors, publicOnly, good }) {
  try {
    const res = await request(url, { headers: { ...headers, range: 'bytes=0-1023' }, timeout, deadline: timeout * 2, publicOnly });
    const okType = !/^(?:text\/html|application\/json)/i.test(res.headers['content-type'] || '');
    if (res.status < 200 || res.status >= 300 || !okType || (needCors && !res.headers['access-control-allow-origin'])) {
      res.abort();
      return false;
    }
    const { head } = await peek(res.stream, 1024);
    res.abort();
    return good(head);
  } catch {
    return false;
  }
}

/** Host -> headers map from the extension: keep it small and well-formed. */
function cleanHostHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [host, headers] of Object.entries(input).slice(0, 20)) {
    if (/^[\w.:[\]-]+$/.test(host) && headers && typeof headers === 'object') out[host.toLowerCase()] = headers;
  }
  return out;
}

const sleep = (ms) =>
  new Promise((r) => {
    setTimeout(r, ms).unref();
  });

class CastManager {
  constructor({ devices, relay, port, defaultHost, advertise = null, watch = {}, reencode = true }) {
    this.devices = devices;
    this.relay = relay;
    this.port = port;
    this.defaultHost = defaultHost; // address, or a function for "whatever we have now"
    this.advertise = advertise; // what the user told us to use, no guessing
    this.localHost = '127.0.0.1'; // where our own ffmpeg finds us
    this.watchOptions = watch === false ? null : { ...WATCH_DEFAULTS, ...watch };
    this.reencode = reencode;
    this.sessions = new Map();
    this.learned = new Map(); // device id -> Set of things direct playback failed for
    this.gcTimer = setInterval(() => this.expireIdle(), 5 * 60 * 1000);
    this.gcTimer.unref();
  }

  close() {
    clearInterval(this.gcTimer);
    for (const id of [...this.sessions.keys()]) this.endSession(id);
  }

  /** Our address as this device can reach it. */
  async baseUrlFor(device) {
    // A TV browser already showed which address works for it, e.g. through NAT.
    if (device.origin) return device.origin;
    if (this.advertise) return `http://${authority(this.advertise, this.port)}`;
    const fallback = typeof this.defaultHost === 'function' ? this.defaultHost() : this.defaultHost;
    const host = (await routeTo(device.host)) || localAddressFor(device.host, fallback);
    return `http://${authority(host, this.port)}`;
  }

  /** Normalise a media description coming from the extension / UI / API. */
  async normalize(input) {
    if (!input || !input.url) throw new CastError('BAD_MEDIA', '缺少视频地址');
    if (!isHttpUrl(input.url) || (input.audioUrl && !isHttpUrl(input.audioUrl))) {
      throw new CastError('BAD_MEDIA', '视频地址必须以 http:// 或 https:// 开头');
    }
    const publicOnly = !isPrivateHostUrl(input.pageUrl || input.url);
    // Look at the media once with the full browser context: confirms the kind,
    // catches DRM, live-ness and expired links before we bother the TV.
    const { p, headers } = await probeAs(input, input.url, { publicOnly });
    const media = {
      url: input.url,
      audioUrl: input.audioUrl || null,
      audioHeaders: input.audioHeaders || null,
      kind: input.kind || detectKind(input.url, input.mime),
      mime: input.mime || null,
      headers,
      hostHeaders: cleanHostHeaders(input.hostHeaders),
      title: input.title || null,
      poster: input.poster || null,
      drm: input.drm || null,
      live: input.live ?? null,
      length: p.length || null,
      publicOnly,
    };
    if (!p.ok) {
      throw new CastError(
        'UNREACHABLE',
        `网关无法获取该视频（${p.status ? `HTTP ${p.status}` : p.error}）。链接可能已过期，请回到网页重新播放后再投屏。`,
      );
    }
    if (!p.kind && (/^(?:hls|dash)$/.test(media.kind) || NOT_VIDEO.test(p.headers?.['content-type'] || ''))) {
      throw new CastError('NOT_MEDIA', '这个地址返回的是网页而不是视频，多半是登录已失效或链接已过期。请回到网页重新播放后再投屏。');
    }
    media.kind = p.kind || media.kind || 'progressive';
    media.mime = p.mime || mimeFor(media.kind, media.url, p.headers?.['content-type'] || media.mime);
    // A master playlist mentions neither encryption nor live-ness; its variants do.
    let info = p;
    if (p.isMaster && p.hls.variants[0]) {
      const v = await probe(p.hls.variants[0].url, this.relayHeaders(media, p.hls.variants[0].url), { publicOnly });
      if (v.ok && v.hls) info = v;
    }
    media.drm = media.drm || p.drm || info.drm || null;
    media.live = media.kind === 'progressive' ? Boolean(media.live) : Boolean(info.live);
    media.fmp4 = Boolean(info.hls?.fmp4);
    return media;
  }

  /** What the relay would send to `url` for this media (credentials stay on their site). */
  relayHeaders(media, url) {
    const src = { url: media.url, headers: media.headers, hostHeaders: new Map(Object.entries(media.hostHeaders)) };
    return this.relay ? this.relay.headersFor(src, url) : media.headers;
  }

  async plan(media, device, requested = 'auto') {
    if (media.drm) {
      throw new CastError(
        'DRM',
        `该视频受 ${media.drm === true ? '' : media.drm} DRM 版权保护，第三方无法投屏。请使用该网站官方 App 的投屏功能。`,
      );
    }
    const renderer = device.renderer;
    const ffmpeg = ffmpegAvailable();
    const needsMux = Boolean(media.audioUrl);
    if (requested === 'direct' || requested === 'proxy') {
      if (needsMux) throw new CastError('NEEDS_FFMPEG', '音视频分离的视频只能用“转封装”模式');
      return requested;
    }
    if (requested === 'transcode') {
      if (!ffmpeg) throw new CastError('NEEDS_FFMPEG', '网关未安装 ffmpeg，无法转封装');
      return 'transcode';
    }

    // auto
    if (needsMux) {
      if (!ffmpeg) throw new CastError('NEEDS_FFMPEG', '该视频音视频分离，需要在网关安装 ffmpeg 才能投屏');
      return 'transcode';
    }
    const support = renderer.supports ? await renderer.supports(media.mime) : 'unknown';
    const dlnaDash = device.type === 'dlna' && media.kind === 'dash' && support !== 'yes';
    // Browsers and Chromecast never play these containers, some TVs do.
    const legacy = /x-flv|x-msvideo/.test(media.mime) && (device.type !== 'dlna' || support !== 'yes');
    if ((support === 'no' || dlnaDash || legacy) && ffmpeg) return 'transcode';
    // Without ffmpeg an unlisted format is still worth a try (many TVs play HLS
    // but do not list it); these two are not.
    if (dlnaDash || (legacy && device.type !== 'dlna')) {
      throw new CastError('NEEDS_FFMPEG', `这台设备不能直接播放 ${media.kind === 'dash' ? 'DASH' : media.mime} 格式，在网关安装 ffmpeg 后即可自动转换`);
    }

    // This TV already failed to play such a URL by itself (old TLS, no HLS over https ...).
    if (this.learned.get(device.id)?.has(directKey(media))) return 'proxy';

    // Chromecast / browser receivers load HLS & DASH via MSE, which needs CORS.
    const needCors = device.type !== 'dlna' && media.kind !== 'progressive';
    // Even when the page sent cookies the CDN often does not check them, and
    // direct playback keeps the gateway out of the data path. Probing is cheap.
    // Not over https to a DLNA TV, though: many players have no TLS or outdated
    // root certificates, and we cannot find out from here. The relay is http.
    const directOk = await probeDirect(media, { needCors, plainHttp: device.type === 'dlna' });
    return directOk ? 'direct' : 'proxy';
  }

  /** Deliveries to try, in order. A mode the user picked by hand is not second-guessed. */
  ladder(media, first, requested) {
    const mux = ffmpegAvailable() ? [{ mode: 'transcode' }, { mode: 'transcode', reencode: true }] : [];
    if (first === 'transcode') return media.audioUrl || requested === 'transcode' ? mux : [...mux, { mode: 'proxy' }];
    if (requested !== 'auto') return [{ mode: first }];
    return first === 'direct' ? [{ mode: 'direct' }, { mode: 'proxy' }, ...mux] : [{ mode: 'proxy' }, ...mux];
  }

  async cast({ deviceId, media: input, mode = 'auto' }) {
    const device = this.devices.get(deviceId);
    if (!device) throw new CastError('NO_DEVICE', '找不到该电视，请刷新设备列表');
    const media = await this.normalize(input);
    const first = await this.plan(media, device, mode);
    const now = Date.now();
    const session = {
      id: crypto.randomBytes(8).toString('hex'),
      deviceId,
      deviceName: device.name,
      device,
      media,
      mode: first,
      requested: mode,
      rungs: this.ladder(media, first, mode),
      attempts: [], // deliveries that failed, with the reason
      phase: 'starting', // starting | playing | unverified | failed
      problem: null,
      createdAt: now,
      lastActivity: now,
      offset: 0,
      duration: null,
      sources: [],
      job: null,
    };
    // An older session must not fall back onto the TV while this one starts.
    for (const s of this.sessions.values()) if (s.deviceId === deviceId) s.unwatched = true;
    this.sessions.set(session.id, session);
    try {
      await this.advance(session);
    } catch (err) {
      // Whatever was playing before stays under control of its own session.
      this.endSession(session.id);
      throw err instanceof CastError ? err : new CastError('DEVICE_ERROR', `连不上电视：${err.message}`);
    }
    // One active session per device.
    for (const [sid, s] of this.sessions) if (s !== session && s.deviceId === deviceId) this.endSession(sid);
    if (this.watchOptions) {
      this.watch(session).catch((err) => log.warn('cast', `watch: ${err.stack || err.message}`));
    } else session.phase = 'unverified';
    return this.publicSession(session);
  }

  /** Try deliveries until the device accepts one. Throws when none is left. */
  async advance(session) {
    let last = null;
    while (session.rungs.length) {
      const rung = session.rungs.shift();
      if (rung.reencode && !this.worthReencoding(session)) continue;
      this.release(session);
      session.mode = rung.mode;
      session.offset = 0;
      try {
        await this.prepare(session, rung);
        if (!this.alive(session) || session.unwatched) return this.release(session);
        const { device, media } = session;
        log.info('cast', `${device.type} "${device.name}" <- [${session.mode}${rung.reencode ? '+h264' : ''}] ${media.kind} ${shorten(media.url)}`);
        await this.load(session, session.playUrl);
        return undefined;
      } catch (err) {
        // A refusal is worth another try with a different delivery; a TV that
        // cannot be reached is not.
        if (!(err instanceof CastError) && !err.refused) throw err;
        last = err instanceof CastError ? err : new CastError('DEVICE_ERROR', `电视拒绝播放：${err.message}`);
        this.fail(session, last.message);
      }
    }
    throw last || new CastError('DEVICE_ERROR', '没有可用的投屏方式');
  }

  /** Re-encoding only helps when the last attempt copied a codec the TV may not know. */
  worthReencoding(session) {
    const v = session.job?.tracks?.video;
    return this.reencode && Boolean(v && v.copy && v.codec !== 'h264');
  }

  async prepare(session, rung) {
    const { media, device } = session;
    const context = { headers: media.headers, hostHeaders: media.hostHeaders, publicOnly: media.publicOnly };
    if (rung.mode === 'direct') {
      session.playUrl = media.url;
      session.playMime = media.mime;
      return;
    }
    const base = await this.baseUrlFor(device);
    const main = this.relay.createSource({ ...context, url: media.url, kind: media.kind, mime: media.mime });
    session.sources.push(main);
    if (rung.mode === 'proxy') {
      session.playUrl = this.relay.mainUrl(base, main);
      session.playMime = media.mime;
      return;
    }

    const local = `http://${authority(this.localHost, this.port)}`;
    const inputs = [this.relay.mainUrl(local, main)];
    if (media.audioUrl) {
      const audio = this.relay.createSource({
        ...context, url: media.audioUrl, headers: media.audioHeaders || this.relayHeaders(media, media.audioUrl),
      });
      session.sources.push(audio);
      inputs.push(this.relay.mainUrl(local, audio));
    }
    const container = transcode.containerFor(device.type);
    const tracks = await transcode.planTracks(inputs, container, { reencode: rung.reencode });
    if (!tracks) throw new CastError('UNREADABLE', 'ffmpeg 读不出这个视频的内容，无法转封装');
    if (tracks.encodesVideo && !this.reencode) {
      throw new CastError('NEEDS_REENCODE', `视频编码 ${tracks.video.codec} 需要重新编码才能在电视上播放，而网关已用 --no-reencode 关闭重新编码`);
    }
    session.duration = media.live ? null : tracks.duration;
    session.job = transcode.createJob(inputs, container, tracks);
    const spec = transcode.CONTAINERS[container];
    session.playUrl = `${base}/t/${session.id}/stream.${spec.ext}`;
    session.playMime = spec.mime;
  }

  load(session, url) {
    const { device, media } = session;
    return device.renderer.load({
      url,
      mime: session.playMime,
      title: media.title || '网页视频',
      live: media.live || session.mode === 'transcode',
      poster: media.poster,
      fmp4: media.fmp4 && session.mode !== 'transcode',
    });
  }

  fail(session, reason) {
    session.attempts.push({ mode: session.mode, reencode: Boolean(session.job?.tracks?.encodesVideo), reason });
    session.problem = reason;
    log.info('cast', `"${session.deviceName}" ${session.mode} failed: ${reason}`);
  }

  // ---- watchdog -------------------------------------------------------------

  alive(session) {
    return this.sessions.get(session.id) === session;
  }

  async watch(session) {
    while (this.alive(session)) {
      const verdict = await this.observe(session);
      if (!verdict || !this.alive(session)) return;
      if (verdict.phase !== 'failed') {
        session.phase = verdict.phase;
        session.problem = null;
        this.learn(session);
        return;
      }
      this.fail(session, verdict.reason);
      if (!verdict.final && session.rungs.length) {
        try {
          await this.advance(session);
          continue;
        } catch (err) {
          session.problem = err.message;
        }
      }
      session.phase = 'failed';
      return;
    }
  }

  /** Follow one delivery until it is clear whether the TV plays it. */
  async observe(session) {
    const { intervalMs, graceMs, timeoutMs } = this.watchOptions;
    const start = Date.now();
    let playing = 0;
    let stopped = 0;
    let firstPosition = null;
    for (;;) {
      await sleep(intervalMs);
      if (!this.alive(session)) return null;
      // Someone is already using the remote control: they can see the picture.
      if (session.touched) return { phase: 'playing' };
      if (session.unwatched) return { phase: 'unverified' };
      const st = await session.device.renderer.getStatus().catch(() => ({ state: 'unknown' }));
      const elapsed = Date.now() - start;
      const seen = this.traffic(session);

      if (st.error && st.state !== 'unknown') return { phase: 'failed', ...this.explain(session, seen, st.error) };
      if (st.state === 'playing') {
        // Some TVs say PLAYING while they are still trying to connect, so ask
        // for progress or for the claim to hold up.
        if (firstPosition === null) firstPosition = st.position;
        if (++playing >= 3 || (st.position != null && st.position > (firstPosition ?? 0))) return { phase: 'playing' };
      } else playing = 0;
      if (st.state === 'paused' && elapsed > graceMs) return { phase: 'playing' };

      // Right after SetAVTransportURI a healthy TV is briefly STOPPED as well.
      stopped = st.state === 'stopped' || st.state === 'idle' ? stopped + 1 : 0;
      if (stopped >= 2 && elapsed > graceMs) return { phase: 'failed', ...this.explain(session, seen) };

      if (elapsed > timeoutMs) {
        const starved = !seen || seen.mediaBytes === 0;
        if (st.state === 'loading' && starved) return { phase: 'failed', ...this.explain(session, seen) };
        return { phase: 'unverified' };
      }
    }
  }

  /** What the device downloaded through us; null in direct mode, where we cannot see it. */
  traffic(session) {
    if (session.mode === 'direct') return null;
    const own = (session.job || session.sources[0]).stats;
    const upstream = session.sources.map((s) => s.stats);
    return {
      requests: own.requests,
      mediaBytes: own.mediaBytes,
      upstreamStatus: upstream.map((s) => s.lastStatus).find((c) => c >= 400) || null,
      error: own.lastError || upstream.map((s) => s.lastError).find(Boolean) || null,
    };
  }

  /** Turn the evidence into a sentence; `final` when no other delivery can help. */
  explain(session, seen, deviceError) {
    if (seen?.upstreamStatus) {
      return { final: true, reason: `视频网站拒绝了网关的请求（HTTP ${seen.upstreamStatus}），链接可能已过期，请回到网页重新播放后再投屏` };
    }
    if (seen && seen.requests === 0) {
      return { reason: '电视接受了投屏指令，但没有来网关取视频。请检查电视和网关是否在同一网络、是否开启了访客网络或 AP 隔离' };
    }
    if (seen?.error) return { reason: `网关取视频时出错：${seen.error}` };
    if (seen) {
      const hint = ffmpegAvailable() ? '' : '。在网关安装 ffmpeg 后可以自动转换格式';
      return { reason: (deviceError || '电视取到了数据但没有播放，可能不支持这种格式或编码') + hint };
    }
    return { reason: deviceError || '电视自己访问视频网站失败' };
  }

  /** Remember that this TV cannot fetch such URLs itself, so the next cast starts faster. */
  learn(session) {
    if (session.phase !== 'playing' || session.mode === 'direct') return;
    if (!session.attempts.some((a) => a.mode === 'direct')) return;
    const known = this.learned.get(session.deviceId) || new Set();
    this.learned.set(session.deviceId, known.add(directKey(session.media)));
  }

  // ---- sessions -------------------------------------------------------------

  /** Drop the relay sources / ffmpeg of the current delivery. */
  release(session) {
    for (const src of session.sources) this.relay.remove(src.id);
    session.sources = [];
    transcode.stopJob(session.job);
  }

  endSession(id) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.release(s);
    this.sessions.delete(id);
  }

  /** Captured cookies live in the session, so an abandoned one must not stay around. */
  expireIdle(now = Date.now()) {
    for (const [id, s] of this.sessions) {
      const last = Math.max(s.lastActivity, ...s.sources.map((src) => src.lastAccess));
      if (now - last > SESSION_IDLE_MS) this.endSession(id);
    }
  }

  async control(id, action, value) {
    const s = this.sessions.get(id);
    if (!s) throw new CastError('NO_SESSION', '投屏会话不存在或已结束');
    const device = this.devices.get(s.deviceId);
    if (!device) throw new CastError('NO_DEVICE', '电视已离线');
    s.lastActivity = Date.now();
    try {
      return await this.perform(s, device.renderer, action, value);
    } catch (err) {
      throw err instanceof CastError ? err : new CastError('DEVICE_ERROR', `电视没有执行：${err.message}`);
    }
  }

  async perform(s, r, action, value) {
    switch (action) {
      case 'play':
        await r.play();
        break;
      case 'pause':
        await r.pause();
        s.touched = true;
        break;
      case 'stop':
        await r.stop().catch(() => {});
        this.endSession(s.id);
        return { ok: true, ended: true };
      case 'seek': {
        const t = Math.max(0, Number(value) || 0);
        if (s.mode === 'transcode') {
          // A live remux has no byte ranges; restart ffmpeg at the new offset.
          await this.load(s, `${s.playUrl}?ss=${Math.floor(t)}`);
          s.offset = Math.floor(t);
        } else {
          await r.seek(t);
        }
        s.touched = true;
        break;
      }
      case 'volume':
        await r.setVolume(Number(value));
        break;
      default:
        throw new CastError('BAD_ACTION', `未知操作 ${action}`);
    }
    return { ok: true };
  }

  async status(id) {
    const s = this.sessions.get(id);
    if (!s) throw new CastError('NO_SESSION', '投屏会话不存在或已结束');
    const device = this.devices.get(s.deviceId);
    const st = device ? { ...(await device.renderer.getStatus().catch((e) => ({ state: 'unknown', error: e.message }))) } : { state: 'offline' };
    if (st.state === 'playing') s.lastActivity = Date.now();
    if (s.mode === 'transcode') {
      if (st.position != null) st.position += s.offset;
      // The TV sees an endless stream; the real length is known from the source.
      st.duration = s.duration;
    }
    return { ...this.publicSession(s), status: st };
  }

  publicSession(s) {
    return {
      id: s.id,
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      mode: s.mode,
      reencode: Boolean(s.job?.tracks?.encodesVideo),
      phase: s.phase,
      problem: s.problem,
      attempts: s.attempts,
      kind: s.media.kind,
      title: s.media.title,
      live: s.media.live,
      playUrl: s.playUrl,
      createdAt: s.createdAt,
    };
  }

  list() {
    return [...this.sessions.values()].map((s) => this.publicSession(s));
  }
}

function directKey(media) {
  return `${media.kind}:${new URL(media.url).protocol}`;
}

function shorten(u) {
  return u.length > 90 ? `${u.slice(0, 87)}...` : u;
}

module.exports = { CastManager, CastError, localAddressFor, routeTo, authority, probeDirect };
