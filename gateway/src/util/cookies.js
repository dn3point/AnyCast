'use strict';
// A small cookie jar for one cast. Some CDNs hand out a token with the playlist
// (Set-Cookie) and demand it for every segment; the browser does this silently,
// so the relay has to as well.

const net = require('node:net');
const { siteOf } = require('./net-guard');

const MAX_COOKIES = 100;

function parseSetCookie(line, url) {
  const [pair, ...attrs] = String(line).split(';');
  const eq = pair.indexOf('=');
  if (eq < 1) return null;
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  const c = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: host,
    hostOnly: true,
    path: u.pathname.replace(/\/[^/]*$/, '') || '/',
    secure: false,
    expires: Infinity,
  };
  let maxAge = null;
  for (const a of attrs) {
    const i = a.indexOf('=');
    const key = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase();
    const value = i < 0 ? '' : a.slice(i + 1).trim();
    if (key === 'domain' && value) {
      const d = value.replace(/^\./, '').toLowerCase();
      if (d === host) c.hostOnly = net.isIP(host) !== 0;
      // Neither another site's cookie nor one for a whole TLD ("com.cn").
      else if (host.endsWith(`.${d}`) && !siteOf(host).endsWith(`.${d}`)) {
        c.domain = d;
        c.hostOnly = false;
      } else return null;
    } else if (key === 'path' && value.startsWith('/')) c.path = value;
    else if (key === 'secure') c.secure = true;
    else if (key === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
    else if (key === 'expires' && !Number.isNaN(Date.parse(value))) c.expires = Date.parse(value);
  }
  if (maxAge !== null) c.expires = Date.now() + maxAge * 1000;
  return c;
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  store(url, setCookie) {
    for (const line of [].concat(setCookie || [])) {
      const c = parseSetCookie(line, url);
      if (!c) continue;
      const key = `${c.domain}|${c.path}|${c.name}`;
      this.cookies.delete(key);
      this.cookies.set(key, c); // an expired one still overrides the captured value
      if (this.cookies.size > MAX_COOKIES) this.cookies.delete(this.cookies.keys().next().value);
    }
  }

  /** The Cookie header for `url`: what the browser sent, updated by what servers set since. */
  header(url, captured = '') {
    if (!this.cookies.size) return captured;
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const jar = new Map();
    for (const part of String(captured || '').split(/;\s*/)) {
      const eq = part.indexOf('=');
      if (eq > 0) jar.set(part.slice(0, eq), part.slice(eq + 1));
    }
    const now = Date.now();
    for (const c of this.cookies.values()) {
      const hostOk = host === c.domain || (!c.hostOnly && host.endsWith(`.${c.domain}`));
      const pathOk = c.path === '/' || u.pathname === c.path || u.pathname.startsWith(c.path.replace(/\/?$/, '/'));
      if (!hostOk || !pathOk || (c.secure && u.protocol !== 'https:')) continue;
      if (c.expires <= now) jar.delete(c.name);
      else jar.set(c.name, c.value);
    }
    return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

module.exports = { CookieJar, parseSetCookie };
