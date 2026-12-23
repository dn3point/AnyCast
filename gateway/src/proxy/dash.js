'use strict';
// MPEG-DASH manifest rewriting. Segment URLs in DASH are usually *generated*
// by the player from SegmentTemplate + BaseURL, so instead of rewriting each
// URL we map whole directories: `mapDir(absDir)` returns a relay prefix under
// which any relative path is fetched from the original directory.

const { escapeXml, unescapeXml } = require('../util/xml');

const URL_ATTRS = /\b(media|initialization|sourceURL|index|xlink:href)=("([^"]*)"|'([^']*)')/g;

function isMpd(text) {
  return /<MPD[\s>]/.test(String(text).slice(0, 4096));
}

function dirOf(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname.replace(/[^/]*$/, '');
  return u.toString();
}

function countUp(path) {
  return (/^(?:\.\.?\/)*/.exec(path)[0].match(/\.\.\//g) || []).length;
}

/** How many directories above its base the manifest may climb with "../". */
function maxClimb(text) {
  let attrs = 0;
  let bases = 0;
  for (const m of text.matchAll(URL_ATTRS)) attrs = Math.max(attrs, countUp(m[3] ?? m[4]));
  for (const m of text.matchAll(/<BaseURL[^<>]*>([^<]*)<\/BaseURL>/g)) bases = Math.max(bases, countUp(m[1].trim()));
  return attrs + bases;
}

/**
 * @param {string} xml
 * @param {string} mpdUrl absolute URL of the manifest (after redirects)
 * @param {(absDir:string)=>string} mapDir returns an absolute relay URL ending with '/'
 */
function rewriteMpd(xml, mpdUrl, mapDir) {
  // A live manifest may name its own address in <Location>; players then
  // refresh from there and bypass the relay. Without it they use ours.
  let text = String(xml).replace(/<(Location|PatchLocation)\b[^<>]*>[^<]*<\/\1>\s*/g, '');
  const firstPeriod = text.search(/<Period[\s>]/);

  // The player resolves "../audio/x.m4s" itself, against our URL. Keep the
  // directories it may climb over in the path, below the mapped directory.
  const climb = maxClimb(text);
  const map = (dir) => {
    const u = new URL(dir);
    const segs = u.pathname.split('/').filter(Boolean);
    const keep = Math.min(climb, segs.length);
    if (!keep) return mapDir(dir);
    const top = segs.slice(0, segs.length - keep);
    u.pathname = top.length ? `/${top.join('/')}/` : '/';
    return `${mapDir(u.toString())}${segs.slice(segs.length - keep).join('/')}/`;
  };
  const mapAbsolute = (abs) => {
    if (abs.endsWith('/') && !abs.includes('$')) return map(abs);
    const u = new URL(abs);
    // "/v/$RepresentationID$/$Number$.m4s": the player fills in the placeholders,
    // so everything from the first one on must stay in the template.
    const fixed = u.pathname.split('$')[0].replace(/[^/]*$/, '');
    return map(new URL(fixed, u).toString()) + u.pathname.slice(fixed.length) + u.search;
  };

  // 1. BaseURL elements.
  let mpdBase = null; // where the origin's own relative URLs start
  text = text.replace(/<BaseURL([^<>]*)>([^<]*)<\/BaseURL>/g, (m, attrs, inner, offset) => {
    const value = unescapeXml(inner.trim());
    const mpdLevel = firstPeriod === -1 || offset < firstPeriod;
    // A nested relative base resolves against the (already mapped) parent.
    if (!mpdLevel && !/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(value)) return m;
    let abs;
    try {
      abs = new URL(value, mpdLevel ? mpdUrl : mpdBase || mpdUrl);
    } catch {
      return m;
    }
    // file:, ftp: ... have no business in a manifest from the web.
    if (!/^https?:$/.test(abs.protocol)) return '';
    if (mpdLevel) mpdBase = mpdBase || abs.toString();
    return `<BaseURL${attrs}>${escapeXml(mapAbsolute(abs.toString()))}</BaseURL>`;
  });

  // 2. Absolute (or host-relative) URLs in template / segment attributes.
  text = text.replace(URL_ATTRS, (m, attr, quoted, dq, sq) => {
    const value = unescapeXml(dq ?? sq);
    if (!/^(?:https?:)?\/\/?[^/]/i.test(value)) return m;
    let abs;
    try {
      // The URL parser would percent-encode nothing in "$Number$", so templates survive.
      abs = new URL(value, mpdBase || mpdUrl).toString();
    } catch {
      return m;
    }
    return `${attr}="${escapeXml(mapAbsolute(abs))}"`;
  });

  // 3. No MPD-level base: everything is relative to the manifest directory.
  if (!mpdBase) {
    const base = `<BaseURL>${escapeXml(map(dirOf(mpdUrl)))}</BaseURL>`;
    text = text.replace(/(<MPD[^<>]*>)/, (m) => `${m}\n  ${base}`);
  }
  return text;
}

module.exports = { isMpd, rewriteMpd, dirOf };
