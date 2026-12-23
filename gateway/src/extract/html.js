'use strict';
// Static HTML extraction: <video>/<source>, og:video, JSON-LD contentUrl and
// raw .m3u8/.mpd/.mp4 URLs embedded in inline scripts. Also returns <iframe>
// embeds, because many sites host the actual player in a nested page.

const { detectKind } = require('../media');

const MEDIA_EXT = /\.(?:m3u8|mpd|mp4|m4v|webm|mov|flv|mkv)(?=([?#])|$|[,;&|\]}])/i;
const MAX_URL = 4096;

/**
 * Media URLs in free text. Pages are written by strangers and can be megabytes
 * of base64, so cut at characters a URL cannot contain and look at each piece
 * once, instead of letting one big regex backtrack.
 */
function* mediaUrlsIn(text) {
  for (const [token] of text.matchAll(/[^\s"'<>\\()]+/g)) {
    if (token.length > MAX_URL) continue;
    const ext = MEDIA_EXT.exec(token);
    if (!ext) continue;
    const end = ext[1] === '?' ? token.length : ext.index + ext[0].length;
    const start = token.search(/(?:https?:)?\/\//i);
    if (start < 0 || start > ext.index) continue;
    yield token.slice(start, end);
    // "player.html?url=https://cdn/x.m3u8": the address inside is the one we want.
    const inner = token.lastIndexOf('http', ext.index);
    if (inner > start && /^https?:\/\//i.test(token.slice(inner))) yield token.slice(inner, end);
  }
}

function unescapeJs(s) {
  return s
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
}

function attr(tag, name) {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? m[1] ?? m[2] ?? m[3] : null;
}

function extractFromHtml(html, pageUrl) {
  const found = new Map();
  const embeds = new Set();
  const add = (raw, how) => {
    if (!raw) return;
    let url;
    try {
      url = new URL(unescapeJs(raw.trim()), pageUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:/.test(url)) return;
    const kind = detectKind(url);
    if (!kind && how !== 'video-tag' && how !== 'og:video') return;
    if (!found.has(url)) found.set(url, { url, kind: kind || 'progressive', how });
  };

  const text = String(html);
  let title = null;
  const t = /<title[^<>]*>([^<]{1,200})<\/title>/i.exec(text);
  if (t) title = t[1].trim();

  for (const m of text.matchAll(/<(video|source)\b[^<>]*>/gi)) {
    add(attr(m[0], 'src') || attr(m[0], 'data-src'), 'video-tag');
  }
  for (const m of text.matchAll(/<meta\b[^<>]*>/gi)) {
    const prop = (attr(m[0], 'property') || attr(m[0], 'name') || '').toLowerCase();
    if (/^(og:video(:secure_url|:url)?|twitter:player:stream)$/.test(prop)) add(attr(m[0], 'content'), 'og:video');
    if (prop === 'og:title' && !title) title = attr(m[0], 'content');
  }
  for (const m of text.matchAll(/"(?:contentUrl|embedUrl|videoUrl|playUrl|hlsUrl|m3u8|url)"\s*:\s*"([^"]+)"/gi)) {
    add(m[1], 'json');
  }
  const unescaped = unescapeJs(text);
  for (const u of mediaUrlsIn(unescaped)) add(u, 'regex');

  for (const m of text.matchAll(/<iframe\b[^<>]*>/gi)) {
    const src = attr(m[0], 'src') || attr(m[0], 'data-src');
    if (!src || /^(about|javascript|data):/i.test(src)) continue;
    try {
      embeds.add(new URL(unescapeJs(src), pageUrl).toString());
    } catch {
      /* ignore */
    }
  }
  return { title, candidates: [...found.values()], embeds: [...embeds] };
}

module.exports = { extractFromHtml, unescapeJs };
