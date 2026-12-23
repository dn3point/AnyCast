'use strict';
// Extraction pipeline: turn "a page URL, maybe with sniffed candidates" into a
// ranked list of playable media URLs, each verified with the browser context
// (Referer / Cookie / UA) that the relay will replay later.

const { request, peek, readBody, lowerKeys, CREDENTIALS, DEFAULT_UA, fetchText } = require('../util/http-client');
const { detectKind, sniffKind, mimeFor, detectDrm, mp4Tracks, isMp4Fragment } = require('../media');
const { isPrivateHostUrl, sameSite } = require('../util/net-guard');
const { inspectHls } = require('../proxy/hls');
const { extractFromHtml } = require('./html');
const tools = require('./tools');
const log = require('../util/log');

const MAX_CANDIDATES = 12;
const MP4_HEADER_BYTES = 64 * 1024;
const MIN_TRACK_BYTES = 32 * 1024; // smaller "files" with a header are DASH init segments

const NOT_VIDEO = /^(?:text\/|image\/|application\/(?:json|xml|xhtml))/i;

const isHttpUrl = (u) => /^https?:\/\//i.test(String(u || ''));

/**
 * The headers a browser showing `pageUrl` would send when it loads `target`:
 * login cookies only to the page's own site, and only the origin as Referer to
 * everybody else. Explicit `headers` (captured for this very URL) win.
 */
function contextHeaders({ headers = {}, pageUrl, cookie, userAgent, noReferer = false } = {}, target = pageUrl) {
  const h = lowerKeys(headers);
  const own = !pageUrl || !target || sameSite(pageUrl, target);
  if (cookie && !h.cookie && own) h.cookie = cookie;
  if (userAgent && !h['user-agent']) h['user-agent'] = userAgent;
  if (!h.referer && !noReferer && isHttpUrl(pageUrl)) {
    const page = new URL(pageUrl);
    page.hash = '';
    h.referer = target && new URL(target).origin !== page.origin ? `${page.origin}/` : page.href;
  }
  if (!h['user-agent']) h['user-agent'] = DEFAULT_UA;
  return lowerKeys(h);
}

/**
 * Fetch the beginning of a URL to learn what it is.
 * @returns {Promise<{ok:boolean,status?:number,kind?:string,mime?:string,drm?:string|null,live?:boolean,isMaster?:boolean,finalUrl?:string,error?:string,headers?:object,text?:string}>}
 */
async function probe(url, headers = {}, { timeout = 8000, wantBody = true, publicOnly = false } = {}) {
  let res;
  try {
    // The deadline also covers a server that sends headers and then nothing.
    res = await request(url, { headers: { ...headers, 'accept-encoding': 'identity' }, timeout, deadline: timeout * 2, publicOnly });
  } catch (err) {
    return { ok: false, error: err.userMessage || err.message };
  }
  const result = { ok: res.status >= 200 && res.status < 300, status: res.status, finalUrl: res.url, headers: res.headers };
  if (!result.ok) {
    res.abort();
    return result;
  }
  const ct = res.headers['content-type'] || '';
  let head = Buffer.alloc(0);
  let ended = false;
  try {
    ({ head, ended } = await peek(res.stream, 1024));
  } catch {
    /* ignore */
  }
  let kind = sniffKind(head) || detectKind(url, ct);
  // Error and login pages often come with status 200 at the video's address.
  if (!sniffKind(head) && (kind === 'hls' || kind === 'dash' || NOT_VIDEO.test(ct))) kind = null;
  if (head.length >= 8 && isMp4Fragment(head)) kind = null;
  result.kind = kind;
  result.mime = kind ? mimeFor(kind, url, ct, head) : null;
  if ((kind === 'hls' || kind === 'dash') && wantBody) {
    const rest = ended ? Buffer.alloc(0) : await readBody(res.stream, 4 * 1024 * 1024).catch(() => Buffer.alloc(0));
    const text = Buffer.concat([head, rest]).toString('utf8');
    result.text = text;
    result.drm = detectDrm(text);
    if (kind === 'hls') {
      const info = inspectHls(text, res.url);
      result.isMaster = info.isMaster;
      result.live = info.live;
      result.hls = info;
    } else {
      result.live = /type="dynamic"/.test(text);
    }
  } else {
    if (kind === 'progressive' && head.toString('latin1', 4, 8) === 'ftyp') {
      if (!ended) {
        const more = await peek(res.stream, MP4_HEADER_BYTES - head.length).catch(() => ({ head: Buffer.alloc(0) }));
        head = Buffer.concat([head, more.head]);
      }
      result.tracks = mp4Tracks(head);
    }
    res.abort();
  }
  if (res.headers['content-length']) result.length = Number(res.headers['content-length']);
  return result;
}

function score(c) {
  let s = 0;
  if (c.kind === 'hls') s += c.isMaster ? 50 : 40;
  else if (c.kind === 'dash') s += 30;
  else if (/mp4|m4v/.test(c.mime || '')) s += 25;
  else s += 10;
  if (c.length && c.length < 2 * 1024 * 1024 && c.kind === 'progressive') s -= 20; // likely ad / preview
  if (c.audioUrl) s += 5;
  if (c.silent) s -= 15;
  if (c.tracks && !c.tracks.video) s -= 25;
  if (/\b(ad|ads|advert|preroll)\b/i.test(c.url)) s -= 30;
  if (c.drm) s -= 100;
  if (c.how === 'network' || c.how === 'extension') s += 5;
  return s;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Put separately served picture and sound back together (Bilibili and other
 * DASH-style sites that give the player plain files instead of a manifest).
 */
function pairTracks(list) {
  const complete = (c) => c.kind === 'progressive' && c.tracks && !c.audioUrl;
  const sounds = list.filter((c) => complete(c) && c.tracks.audio && !c.tracks.video);
  const best = sounds.sort((a, b) => (b.length || 0) - (a.length || 0))[0];
  let paired = false;
  for (const c of list) {
    if (!complete(c) || !c.tracks.video || c.tracks.audio) continue;
    if (best) {
      c.audioUrl = best.url;
      c.audioHeaders = best.headers;
      paired = true;
    } else {
      c.silent = true;
      c.label = c.label || '只有画面，没有找到声音';
    }
  }
  return paired ? list.filter((c) => !sounds.includes(c)) : list;
}

/**
 * Probe with the page's context. A CDN that bans foreign Referers usually lets
 * requests without one pass, so try that before giving up on a 403.
 */
async function probeAs(context, url, options) {
  let headers = contextHeaders(context, url);
  let p = await probe(url, headers, options);
  const guessed = headers.referer && !lowerKeys(context.headers).referer;
  if (guessed && (p.status === 403 || p.status === 401)) {
    const { referer, ...rest } = headers;
    const again = await probe(url, rest, options);
    if (again.ok) [p, headers] = [again, rest];
  }
  return { p, headers };
}

async function verify(candidates, ctx, { publicOnly = false } = {}) {
  const unique = [];
  const seen = new Set();
  for (const c of candidates) {
    if (!c || !c.url || seen.has(c.url) || !/^https?:/i.test(c.url)) continue;
    seen.add(c.url);
    unique.push(c);
  }
  const probed = await mapLimit(unique.slice(0, MAX_CANDIDATES * 2), 6, async (c) => {
    const { p, headers } = await probeAs({ ...ctx, headers: c.headers, noReferer: c.noReferer }, c.url, { publicOnly });
    if (!p.ok || !p.kind) return null;
    if (p.tracks && p.length && p.length < MIN_TRACK_BYTES) return null;
    // A master playlist says nothing about encryption or live-ness; its variants do.
    let inner = null;
    if (p.isMaster && p.hls.variants[0]) inner = await probe(p.hls.variants[0].url, headers, { publicOnly });
    return {
      url: c.url,
      audioUrl: c.audioUrl,
      audioHeaders: c.audioUrl ? c.audioHeaders || contextHeaders({ ...ctx, headers: c.headers }, c.audioUrl) : undefined,
      hostHeaders: c.hostHeaders,
      noReferer: !headers.referer || undefined,
      kind: p.kind,
      mime: p.mime,
      headers,
      title: c.title,
      label: c.label,
      how: c.how,
      drm: p.drm || inner?.drm || c.drm || null,
      live: Boolean(inner ? inner.live : p.live),
      tracks: p.tracks || undefined,
      isMaster: Boolean(p.isMaster),
      length: p.length,
      variants: p.hls?.variants?.length || undefined,
      parts: p.isMaster ? p.hls.children : undefined,
    };
  });
  // The player also fetched the pieces a master playlist consists of (one
  // quality, one language, the subtitles). Offer the whole, not the pieces.
  const parts = new Set(probed.flatMap((c) => c?.parts || []));
  const whole = probed.filter((c) => c && !parts.has(c.url)).map(({ parts: _, ...c }) => c);
  return pairTracks(whole).sort((a, b) => score(b) - score(a)).slice(0, MAX_CANDIDATES);
}

/**
 * @param {object} input
 * @param {string} input.url               page URL or direct media URL
 * @param {object} [input.headers]         request context (referer, cookie, user-agent ...)
 * @param {Array}  [input.candidates]      URLs sniffed client-side (bookmarklet / extension)
 * @param {Array}  [input.frames]          iframe URLs seen client-side
 * @param {boolean}[input.deep]            allow yt-dlp / headless
 * @param {boolean}[input.verifyOnly]      only check the given candidates
 * @param {boolean}[input.thorough]        do not stop at the first find: "none of these is the film"
 */
async function extract(input) {
  const pageUrl = input.url || input.pageUrl;
  const given = lowerKeys(input.headers);
  const ctx = {
    pageUrl: isHttpUrl(pageUrl) ? pageUrl : undefined,
    cookie: input.cookie || given.cookie,
    userAgent: input.userAgent || given['user-agent'],
  };
  // For the page itself; an explicit Referer (typed in by the user) applies here too.
  const pageHeaders = () => contextHeaders({ ...ctx, headers: given });
  const steps = [];
  let title = input.title || null;
  const drmHint = input.drm || null;
  // Only pages on the home network may lead to addresses on the home network.
  const anchor = pageUrl || input.candidates?.[0]?.url || input.candidates?.[0];
  const guard = { publicOnly: !isPrivateHostUrl(anchor) };
  const pool = new Map(); // url -> candidate, over all steps
  /** Record what a step found; true when that is enough. */
  const collect = (step, list) => {
    steps.push({ step, found: list.length });
    for (const c of list) if (!pool.has(c.url)) pool.set(c.url, c);
    return pool.size > 0 && !input.thorough;
  };

  // 1. Client-side candidates are the most reliable: they come from the real page.
  if (Array.isArray(input.candidates) && input.candidates.length) {
    const list = await verify(input.candidates.map((c) => (typeof c === 'string' ? { url: c } : c)), ctx, guard);
    if (collect('client', list)) return finish();
  }

  // Everything below fetches the page; yt-dlp must never see "--option" here.
  if (input.verifyOnly || !isHttpUrl(pageUrl)) return finish();

  // 2. Is the URL itself a media file / manifest?
  const { p: direct } = await probeAs({ ...ctx, headers: given }, pageUrl, guard);
  if (direct.ok && direct.kind) {
    collect('direct', await verify([{ url: pageUrl, how: 'direct', headers: given }], ctx, guard));
    return finish();
  }

  // 3. Static HTML (+ one level of iframes).
  try {
    const { status, text, url: finalUrl } = await fetchText(pageUrl, { headers: pageHeaders(), limit: 5 * 1024 * 1024, deadline: 20000, ...guard });
    if (status >= 200 && status < 400) {
      const page = extractFromHtml(text, finalUrl);
      title = title || page.title;
      let list = await verify(page.candidates, ctx, guard);
      const frames = [...new Set([...(input.frames || []), ...page.embeds])].filter(isHttpUrl).slice(0, 4);
      if (!list.length) {
        for (const frame of frames) {
          const sub = await fetchText(frame, {
            headers: contextHeaders(ctx, frame), limit: 3 * 1024 * 1024, deadline: 15000, ...guard,
          }).catch(() => null);
          if (!sub || sub.status >= 400) continue;
          const inner = extractFromHtml(sub.text, sub.url);
          // From here on the embedded page is "the page": its own site, not the outer login.
          const own = sameSite(frame, pageUrl) ? ctx.cookie : undefined;
          list = await verify(inner.candidates, { ...ctx, pageUrl: frame, cookie: own }, guard);
          if (list.length) break;
        }
      }
      if (collect('html', list)) return finish();
    } else {
      steps.push({ step: 'html', status });
    }
  } catch (err) {
    steps.push({ step: 'html', error: err.message });
  }

  if (input.deep === false) return finish();

  // 4. yt-dlp (site-specific extractors).
  if (tools.ytdlpAvailable()) {
    const found = await tools.extractWithYtdlp(pageUrl);
    const list = await verify(found, ctx, guard);
    if (collect('yt-dlp', list)) return finish();
  }

  // 5. Headless browser sniffing.
  if (tools.headlessAvailable()) {
    const found = await tools.extractWithHeadless(pageUrl, { headers: pageHeaders(), ...guard });
    title = title || found[0]?.title;
    const list = await verify(found, ctx, guard);
    collect('headless', list);
  }

  return finish();

  function finish() {
    const list = [...pool.values()].sort((a, b) => score(b) - score(a)).slice(0, MAX_CANDIDATES);
    const withTitle = list.map((c) => ({ ...c, title: c.title || title || undefined }));
    if (!withTitle.length) log.info('extract', `no media found for ${pageUrl}`);
    return { title, candidates: withTitle, steps, drm: drmHint || withTitle.find((c) => c.drm)?.drm || null };
  }
}

module.exports = { NOT_VIDEO, extract, probe, probeAs, contextHeaders, score, pairTracks, isHttpUrl };
