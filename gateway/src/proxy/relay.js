'use strict';
// The relay is what makes "any" website castable. A TV fetches media like a
// dumb HTTP client: no cookies, no Referer, no custom headers, and Chromecast's
// receiver additionally needs CORS. The relay replays the browser's request
// context against the origin and rewrites manifests so every follow-up request
// (variants, segments, keys, init segments) also flows through the relay.
//
// URL layout (short on purpose; some TVs choke on long URLs):
//   /r/<sourceId>/<n>/<name>      -> one concrete upstream URL (entry n)
//   /r/<sourceId>/d<n>/<rel path> -> any path below upstream directory n (DASH templates)

const crypto = require('node:crypto');
const log = require('../util/log');
const { request, readBody, peek, lowerKeys, CREDENTIALS, DEFAULT_UA } = require('../util/http-client');
const { CookieJar } = require('../util/cookies');
const { EXT_MIME, SEGMENT_EXTS, extOf, sniffKind, isImageSignature, findTsSync } = require('../media');
const { rewriteHlsPlaylist, isHlsPlaylist } = require('./hls');
const { rewriteMpd, isMpd } = require('./dash');
const { sameSite } = require('../util/net-guard');

const SOURCE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ENTRIES = 20000;
const MAX_MANIFEST = 8 * 1024 * 1024;

// Request headers captured from the browser that are worth replaying.
const FORWARD_HEADERS = new Set([
  'referer', 'origin', 'cookie', 'user-agent', 'authorization', 'accept-language',
]);
// Entries that a player comes back to; only plain segments may be recycled.
const PINNED = new Set(['manifest-hls', 'manifest-dash', 'playlist', 'key', 'map', 'media']);
const MAX_RESUMES = 5;
const DLNA_FLAGS = '01700000000000000000000000000000';

const GENERIC_TYPES = /^(?:$|text\/plain|application\/octet-stream|binary\/octet-stream|application\/x-download|application\/force-download|image\/)/;

function newId(bytes = 6) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function safeName(url, kind, ctx = {}) {
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  } catch {
    /* ignore */
  }
  name = name.replace(/[^\w.-]+/g, '_').slice(-60);
  const ext = extOf('x://h/' + name);
  if (kind === 'playlist' || kind === 'manifest-hls') {
    if (ext !== 'm3u8') name = (name || 'index') + '.m3u8';
  } else if (kind === 'manifest-dash') {
    if (ext !== 'mpd') name = (name || 'manifest') + '.mpd';
  } else if (kind === 'segment') {
    if (!SEGMENT_EXTS.has(ext)) name = (name || 'seg') + (ctx.fmp4 ? '.m4s' : '.ts');
  } else if (kind === 'key') {
    name = name || 'key.bin';
  }
  return name || 'media';
}

class Relay {
  constructor({ maxEntries = MAX_ENTRIES } = {}) {
    this.sources = new Map();
    this.maxEntries = maxEntries;
    this.gcTimer = setInterval(() => this.gc(), 10 * 60 * 1000);
    this.gcTimer.unref();
  }

  /**
   * Register a media source together with the request context the browser used.
   * @param {object} media
   * @param {string} media.url
   * @param {object} [media.headers]      headers the browser sent for `url`
   * @param {object} [media.hostHeaders]  host -> headers it sent to other hosts (CDN)
   * @param {string} [media.kind]
   * @param {string} [media.mime]         what the probe found inside; used when the origin does not say
   * @param {boolean}[media.publicOnly]   refuse private addresses (see net-guard.js)
   */
  createSource({ url, headers = {}, hostHeaders = {}, kind, mime = null, publicOnly = false }) {
    const id = newId(9);
    const src = {
      id,
      url,
      headers: pickForwardHeaders(headers),
      hostHeaders: new Map(
        Object.entries(hostHeaders || {}).map(([host, h]) => [host.toLowerCase(), pickForwardHeaders(h)]),
      ),
      publicOnly,
      mime,
      jar: new CookieJar(), // cookies the origin sets while playing
      entries: new Map(), // n -> { url, kind }
      nextEntry: 0,
      entryIndex: new Map(), // url -> n
      dirs: [],
      dirIndex: new Map(),
      created: Date.now(),
      lastAccess: Date.now(),
      // What the player actually did; the cast watchdog reads this.
      stats: { requests: 0, mediaBytes: 0, lastStatus: null, lastError: null },
    };
    this.sources.set(id, src);
    const mainKind = kind === 'hls' ? 'manifest-hls' : kind === 'dash' ? 'manifest-dash' : 'media';
    this.addEntry(src, url, mainKind);
    return src;
  }

  addEntry(src, url, kind) {
    const known = src.entryIndex.get(url);
    if (known !== undefined) return known;
    if (src.entries.size >= this.maxEntries) this.recycle(src);
    const n = src.nextEntry++;
    src.entries.set(n, { url, kind });
    src.entryIndex.set(url, n);
    return n;
  }

  /** Live streams keep adding segments: forget the oldest quarter of them. */
  recycle(src) {
    let quota = Math.max(1, Math.floor(this.maxEntries / 4));
    for (const [n, e] of src.entries) {
      if (PINNED.has(e.kind)) continue;
      src.entries.delete(n);
      if (src.entryIndex.get(e.url) === n) src.entryIndex.delete(e.url);
      if (--quota === 0) return;
    }
  }

  /**
   * Request headers for one upstream URL. A browser never sends site A's
   * cookies to CDN B, so neither do we: other hosts get the headers that were
   * captured for *them*, or none of the credentials.
   */
  headersFor(src, target) {
    let host;
    try {
      host = new URL(target).host.toLowerCase();
    } catch {
      return { ...src.headers };
    }
    if (host === new URL(src.url).host.toLowerCase()) return { ...src.headers };
    const own = src.hostHeaders.get(host);
    const out = { ...src.headers };
    if (own || !sameSite(src.url, target)) {
      // Custom "x-..." headers are usually tokens as well.
      for (const h of Object.keys(out)) if (CREDENTIALS.includes(h) || h.startsWith('x-')) delete out[h];
    }
    return { ...out, ...own };
  }

  addDir(src, dirUrl) {
    const known = src.dirIndex.get(dirUrl);
    if (known !== undefined) return known;
    const n = src.dirs.length;
    src.dirs.push(dirUrl);
    src.dirIndex.set(dirUrl, n);
    return n;
  }

  /** Public URL for entry `n` of `src` as seen from `base` (e.g. http://192.168.1.5:8090). */
  entryUrl(base, src, n, ctx) {
    const e = src.entries.get(n);
    return `${base}/r/${src.id}/${n}/${safeName(e.url, e.kind, ctx)}`;
  }

  mainUrl(base, src) {
    return this.entryUrl(base, src, 0);
  }

  get(id) {
    return this.sources.get(id);
  }

  remove(id) {
    this.sources.delete(id);
  }

  gc() {
    const now = Date.now();
    for (const [id, src] of this.sources) {
      if (now - src.lastAccess > SOURCE_TTL_MS) this.sources.delete(id);
    }
  }

  close() {
    clearInterval(this.gcTimer);
  }

  /**
   * Handle /r/<sid>/<key>/<rest...>. `parts` excludes the leading 'r'.
   */
  async handle(req, res, parts, query) {
    const [sid, key, ...rest] = parts;
    const src = this.sources.get(sid);
    if (!src) return sendError(res, 404, 'Unknown or expired relay source');
    src.lastAccess = Date.now();

    let target;
    let kind;
    if (key && key[0] === 'd') {
      const dir = src.dirs[Number(key.slice(1))];
      if (!dir) return sendError(res, 404, 'Unknown relay directory');
      // `rest` holds raw (still percent-encoded) path segments.
      const rel = rest.join('/') + (query ? `?${query}` : '');
      const resolved = new URL(rel, dir);
      // "..%2f" is a plain name to the URL parser, but not to every web server.
      if (!resolved.toString().startsWith(dir.split('?')[0]) || /\.\.(?:%2f|%5c)/i.test(rel)) {
        return sendError(res, 403, 'Path escapes relay directory');
      }
      target = resolved.toString();
      kind = /\.mpd$/i.test(resolved.pathname) ? 'manifest-dash' : 'segment';
    } else {
      const entry = src.entries.get(Number(key));
      if (!entry) return sendError(res, 404, 'Unknown relay entry');
      target = entry.url;
      kind = entry.kind;
      // Low-latency HLS: the player asks to wait for a given part. Dropping
      // these would make it poll in a tight loop.
      const wait = (query || '').split('&').filter((p) => p.startsWith('_HLS_'));
      if (wait.length) {
        // As text: URLSearchParams would re-encode a signed query.
        const [plain] = target.split('#');
        target = `${plain}${plain.includes('?') ? '&' : '?'}${wait.join('&')}`;
      }
    }
    src.stats.requests++;

    const base = publicBase(req);
    const headers = { 'user-agent': DEFAULT_UA, 'accept-encoding': 'identity', accept: '*/*' };
    // "Range: bytes=0-" (ffmpeg, many TVs) means "everything". For segments we
    // may need to rewrite the body, so ask for a plain 200. A manifest is always
    // rewritten, so a range of the original makes no sense for it.
    const range = req.headers.range;
    const fullRange = /^bytes=0-\s*$/.test(range || '');
    const isManifest = kind === 'manifest-hls' || kind === 'manifest-dash' || kind === 'playlist';
    const rewritable = kind !== 'media' && kind !== 'other';
    if (range && !isManifest && !(fullRange && rewritable)) headers.range = range;
    if (headers.range && req.headers['if-range']) headers['if-range'] = req.headers['if-range'];

    // The TV may hang up at any time, also before the origin has answered.
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const fetchUpstream = (extra = {}) =>
      request(target, {
        headers: { ...headers, ...extra },
        headersFor: (u) => this.headersFor(src, u),
        jar: src.jar,
        publicOnly: src.publicOnly,
        signal: gone.signal,
      });
    let up;
    try {
      up = await fetchUpstream();
    } catch (err) {
      if (gone.signal.aborted) return undefined;
      src.stats.lastError = err.userMessage || err.message;
      log.warn('relay', `upstream error ${short(target)}: ${err.message}`);
      if (err.code === 'EPRIVATE') return sendError(res, 403, 'Blocked: private network address');
      return sendError(res, 502, `Upstream error: ${err.message}`);
    }
    // `current` changes when a broken transfer is resumed.
    const transfer = { current: up, src, refetch: fetchUpstream };
    if (res.destroyed) return up.abort();

    const ok = up.status >= 200 && up.status < 300;
    src.stats.lastStatus = up.status;
    if (!ok) log.warn('relay', `upstream ${up.status} for ${short(target)}`);
    else log.debug('relay', `${up.status} ${short(target)}`);

    const isRange = Boolean(headers.range) && !fullRange;
    const ct = String(up.headers['content-type'] || '').toLowerCase();
    const length = Number(up.headers['content-length'] || 0);
    const maybeManifest =
      ok &&
      !isRange &&
      (isManifest ||
        /mpegurl|dash\+xml/.test(ct) ||
        ((kind === 'media' || kind === 'other') && GENERIC_TYPES.test(ct) && (!length || length < MAX_MANIFEST)));

    // First bytes of the body. Nothing has been promised to the TV yet, so a
    // connection that breaks here can simply be tried again.
    const start = async (n) => {
      for (let tries = 2; tries > 0; tries--) {
        try {
          return await peek(transfer.current.stream, n);
        } catch (err) {
          src.stats.lastError = err.message;
          if (tries === 1 || gone.signal.aborted) break;
          const again = await fetchUpstream().catch(() => null);
          if (!again || again.status !== up.status) break;
          transfer.current = again;
        }
      }
      return { head: null };
    };

    if (maybeManifest) {
      const { head, ended } = await start(4096); // an MPD may open with a long comment
      if (!head) return sendError(res, 502, 'Upstream broke off');
      const sniffed = sniffKind(head);
      if (sniffed === 'hls' || sniffed === 'dash') {
        const restBuf = ended ? Buffer.alloc(0) : await readBody(transfer.current.stream, MAX_MANIFEST).catch(() => null);
        if (!restBuf) return sendError(res, 502, 'Manifest too large or truncated');
        const body = Buffer.concat([head, restBuf]).toString('utf8');
        const rewritten = sniffed === 'hls'
          ? this.rewriteHls(src, body, transfer.current.url, base)
          : this.rewriteDash(src, body, transfer.current.url, base);
        const buf = Buffer.from(rewritten, 'utf8');
        res.writeHead(200, {
          ...corsHeaders(),
          'Content-Type': sniffed === 'hls' ? 'application/vnd.apple.mpegurl' : 'application/dash+xml',
          'Content-Length': buf.length,
          'Cache-Control': 'no-cache',
        });
        return res.end(req.method === 'HEAD' ? undefined : buf);
      }
      return this.pipeMedia(req, res, transfer, target, kind, head, ended);
    }

    if (ok && !isRange && kind === 'segment') {
      // Possibly a TS segment disguised as an image: strip the fake header.
      const { head, ended } = await start(16384);
      if (!head) return sendError(res, 502, 'Upstream broke off');
      if (isImageSignature(head)) {
        const sync = findTsSync(head);
        if (sync > 0) {
          log.debug('relay', `stripped ${sync}-byte fake image header from ${short(target)}`);
          return this.pipeMedia(req, res, transfer, target, kind, head.subarray(sync), ended, {
            contentType: 'video/mp2t',
            lengthDelta: -sync,
          });
        }
      }
      return this.pipeMedia(req, res, transfer, target, kind, head, ended);
    }

    return this.pipeMedia(req, res, transfer, target, kind, null, false);
  }

  pipeMedia(req, res, transfer, target, kind, head, ended, fix = {}) {
    const up = transfer.current;
    const out = { ...corsHeaders(), 'transferMode.dlna.org': 'Streaming' };
    let ct = String(up.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (fix.contentType) ct = fix.contentType;
    else if (GENERIC_TYPES.test(ct)) ct = (kind === 'media' && transfer.src.mime) || EXT_MIME[extOf(target)] || (kind === 'segment' ? 'video/mp2t' : ct || 'application/octet-stream');
    out['Content-Type'] = ct;
    const encoded = up.headers['content-encoding'] && up.headers['content-encoding'] !== 'identity';
    const delta = fix.lengthDelta || 0;
    if (up.headers['content-length'] && !encoded) {
      out['Content-Length'] = Math.max(0, Number(up.headers['content-length']) + delta);
    }
    if (encoded) out['Content-Encoding'] = up.headers['content-encoding'];
    for (const h of ['content-range', 'accept-ranges', 'last-modified', 'etag', 'cache-control', 'expires']) {
      if (up.headers[h] && !(delta && h === 'content-range')) out[h] = up.headers[h];
    }
    if (!out['accept-ranges'] && !delta && /^(video|audio)\//.test(ct)) out['accept-ranges'] = 'bytes';
    if (req.headers['getcontentfeatures.dlna.org']) {
      out['contentFeatures.dlna.org'] = `DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=${DLNA_FLAGS}`;
    }
    res.writeHead(up.status, out);
    if (req.method === 'HEAD') {
      up.abort();
      return res.end();
    }
    return this.stream(res, transfer, head, ended, { total: out['Content-Length'], delta });
  }

  /**
   * Copy the upstream body to the TV. CDNs drop long transfers (a paused film
   * leaves the connection idle for minutes); as long as the total length is
   * known, pick up with a Range request where it broke instead of failing the TV.
   */
  stream(res, transfer, head, ended, { total, delta }) {
    const { stats } = transfer.src;
    const ok = transfer.current.status < 300;
    const m = /^bytes (\d+)-(\d+)\//.exec(transfer.current.headers['content-range'] || '');
    const first = m ? Number(m[1]) : 0;
    let sent = 0; // bytes of the (possibly shortened) body given to the TV
    let resumes = 0;
    let lastBreak = -1;
    const count = (n) => {
      sent += n;
      if (ok) stats.mediaBytes += n;
    };

    if (head && head.length) {
      res.write(head);
      count(head.length);
    }
    if (ended) return res.end();

    const pump = (stream) => {
      let settled = false;
      const settle = (fn) => (...args) => {
        if (settled) return;
        settled = true;
        stream.unpipe(res);
        fn(...args);
      };
      const finish = settle(() => (total === undefined || sent >= total ? res.end() : broken(new Error('upstream closed early'))));
      const fail = settle((err) => broken(err));
      stream.on('data', (chunk) => count(chunk.length));
      stream.on('end', finish);
      stream.on('error', fail);
      stream.on('close', () => (stream.readableEnded ? finish() : fail(new Error('upstream closed early'))));
      if (stream.readableEnded) return finish();
      stream.pipe(res, { end: false });
      return undefined;
    };

    const broken = async (err) => {
      if (res.destroyed || res.writableEnded) return;
      if (sent > lastBreak) resumes = 0; // it moved since last time
      if (!ok || total === undefined || resumes >= MAX_RESUMES) {
        stats.lastError = err.message;
        res.destroy();
        return;
      }
      resumes++;
      lastBreak = sent;
      const from = first + sent - delta;
      const etag = transfer.current.headers.etag;
      const ifRange = etag && !etag.startsWith('W/') ? { 'if-range': etag } : {};
      try {
        // The TV is paused and its buffer is full: come back when it wants more.
        if (res.writableNeedDrain) await new Promise((r) => res.once('drain', r).once('close', r));
        if (res.destroyed) return;
        const next = await transfer.refetch({ range: `bytes=${from}-${m ? m[2] : ''}`, ...ifRange });
        if (res.destroyed) return next.abort();
        const got = /^bytes (\d+)-/.exec(next.headers['content-range'] || '');
        if (next.status !== 206 || !got || Number(got[1]) !== from) {
          next.abort();
          throw new Error(`cannot resume (HTTP ${next.status})`);
        }
        log.debug('relay', `resumed at byte ${from} after: ${err.message}`);
        transfer.current = next;
        pump(next.stream);
      } catch (e) {
        stats.lastError = e.message;
        res.destroy();
      }
    };

    pump(transfer.current.stream);
    return undefined;
  }

  rewriteHls(src, body, playlistUrl, base) {
    if (!isHlsPlaylist(body)) return body;
    return rewriteHlsPlaylist(body, playlistUrl, (abs, kind, ctx) => {
      const n = this.addEntry(src, abs, kind);
      return this.entryUrl(base, src, n, ctx);
    });
  }

  rewriteDash(src, body, mpdUrl, base) {
    if (!isMpd(body)) return body;
    return rewriteMpd(body, mpdUrl, (dir) => `${base}/r/${src.id}/d${this.addDir(src, dir)}/`);
  }
}

function pickForwardHeaders(headers) {
  const out = {};
  for (const [key, v] of Object.entries(lowerKeys(headers))) {
    if (FORWARD_HEADERS.has(key) || key.startsWith('x-')) out[key] = v;
  }
  return out;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  };
}

function publicBase(req) {
  const host = req.headers.host || `${req.socket.localAddress}:${req.socket.localPort}`;
  return `http://${host}`;
}

function sendError(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { ...corsHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
  return res.end(message);
}

function short(url) {
  return url.length > 120 ? `${url.slice(0, 117)}...` : url;
}

module.exports = { Relay, GENERIC_TYPES, pickForwardHeaders, corsHeaders, publicBase, safeName };
