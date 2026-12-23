'use strict';
// Minimal HTTP(S) client on top of node:http so we keep full control over
// request headers (Referer / Cookie / Origin are "forbidden" in fetch-land),
// never decompress media bodies, and can stream responses straight through.

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream');
const { isUtf8 } = require('node:buffer');
const { publicGuard, lanGuard, sameSite } = require('./net-guard');

const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/130.0.0.0 Mobile Safari/537.36';

const TV_UA = 'AnyCast-Probe/0.1 (SmartTV; DLNADOC/1.50) Lavf/60';

const agentOptions = { keepAlive: true, maxSockets: 64 };
// One pool per guard, so a guarded request can never reuse an unguarded socket.
const pools = new Map([publicGuard, lanGuard].map((guard) => [guard, {
  http: new http.Agent({ ...agentOptions, lookup: guard.lookup }),
  https: new https.Agent({ ...agentOptions, lookup: guard.lookup }),
}]));

const DECODERS = {
  gzip: () => zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
  'x-gzip': () => zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
  deflate: () => zlib.createInflate(),
  br: () => zlib.createBrotliDecompress(),
};

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// Headers that identify the user. They only go to the site they were captured for.
const CREDENTIALS = ['cookie', 'authorization'];

/**
 * Perform a request and resolve once response headers arrive.
 *
 * Redirects are followed here. Which headers the next hop gets is decided by
 * `headersFor(url)` when given (the relay knows what the browser sent to each
 * host); otherwise credentials stay within the same site, as in a browser.
 *
 * `publicOnly` refuses private addresses on every hop; without it only this
 * machine's own loopback services are off limits (see net-guard.js).
 * `deadline` limits the whole exchange including the body; `timeout` only the
 * wait for headers. `signal` aborts at any point, also before headers.
 * Compressed bodies are decoded: we ask for identity, but some CDNs gzip their
 * manifests regardless, and a TV cannot be expected to cope with that.
 *
 * @returns {Promise<{status:number, headers:object, url:string, stream:import('http').IncomingMessage, abort:Function}>}
 */
function request(url, opts = {}) {
  const {
    method = 'GET',
    timeout = 15000,
    streamTimeout = 120000,
    maxRedirects = 5,
    publicOnly = false,
    headersFor,
    jar,
    signal,
    deadline,
    body,
  } = opts;
  const guard = publicOnly ? publicGuard : lanGuard;
  const pool = pools.get(guard);
  let active = null;
  let timer = null;

  return new Promise((resolve, reject) => {
    const attempt = (currentUrl, redirectsLeft, currentHeaders, currentMethod, isRetry = false) => {
      let responded = false;
      let u;
      try {
        u = new URL(currentUrl);
      } catch {
        throw new Error(`Invalid URL: ${currentUrl}`);
      }
      const isHttps = u.protocol === 'https:';
      if (!isHttps && u.protocol !== 'http:') throw new Error(`Unsupported protocol: ${u.protocol}`);
      guard.check(u.hostname);
      const sent = { ...currentHeaders };
      if (jar) {
        const cookie = jar.header(currentUrl, sent.cookie);
        if (cookie) sent.cookie = cookie;
      }

      const req = (isHttps ? https : http).request(
        u,
        {
          method: currentMethod,
          headers: sent,
          agent: isRetry ? false : isHttps ? pool.https : pool.http,
          lookup: guard.lookup,
          timeout,
        },
        (res) => {
          responded = true;
          if (jar && res.headers['set-cookie']) jar.store(currentUrl, res.headers['set-cookie']);
          if (REDIRECTS.has(res.statusCode) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            // Runs outside the Promise executor: an exception here would end the process.
            try {
              const next = redirectTarget(res.headers.location, u);
              const nextHeaders = headersFor
                ? { ...currentHeaders, cookie: undefined, authorization: undefined, ...lowerKeys(headersFor(next)) }
                : { ...currentHeaders };
              if (!headersFor && (!sameSite(currentUrl, next) || (isHttps && next.startsWith('http:')))) {
                for (const h of CREDENTIALS) delete nextHeaders[h];
              }
              attempt(next, redirectsLeft - 1, lowerKeys(nextHeaders), res.statusCode === 303 ? 'GET' : currentMethod);
            } catch (err) {
              reject(err);
            }
            return;
          }
          // Headers are in; from now on only guard against a stalled body.
          req.setTimeout(streamTimeout);
          const out = {
            status: res.statusCode,
            headers: res.headers,
            url: currentUrl,
            stream: res,
            abort: () => req.destroy(),
          };
          const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
          const decoder = currentMethod !== 'HEAD' && res.statusCode !== 206 && DECODERS[encoding];
          if (decoder) {
            out.stream = decoder();
            out.headers = { ...res.headers };
            delete out.headers['content-encoding'];
            delete out.headers['content-length'];
            pipeline(res, out.stream, () => {}); // errors surface on out.stream
          }
          res.once('close', () => clearTimeout(timer));
          resolve(out);
        },
      );
      active = req;
      req.on('timeout', () => req.destroy(new Error(`Upstream timeout: ${u.host}`)));
      req.on('error', (err) => {
        // A keep-alive socket the server closed while it sat idle: not a real
        // failure, so try once more on a fresh connection.
        const stale = req.reusedSocket && (err.code === 'ECONNRESET' || err.code === 'EPIPE');
        if (stale && !responded && !isRetry && !body && !signal?.aborted) {
          try {
            attempt(currentUrl, redirectsLeft, currentHeaders, currentMethod, true);
          } catch (e) {
            reject(e);
          }
          return;
        }
        reject(err);
      });
      if (body) req.write(body);
      req.end();
    };

    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    signal?.addEventListener('abort', () => active?.destroy(new Error('aborted')), { once: true });
    if (deadline) timer = setTimeout(() => active?.destroy(new Error('Upstream too slow')), deadline);
    const first = headersFor ? { ...lowerKeys(opts.headers), ...lowerKeys(headersFor(url)) } : lowerKeys(opts.headers);
    attempt(url, maxRedirects, first, method);
  }).catch((err) => {
    clearTimeout(timer);
    throw err;
  });
}

/** Absolute URL for a Location header, which may hold raw UTF-8 (or GBK ...) bytes. */
function redirectTarget(location, base) {
  const bytes = Buffer.from(location, 'latin1');
  const text = isUtf8(bytes)
    ? bytes.toString('utf8')
    : location.replace(/[\x80-\xff]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  let next;
  try {
    next = new URL(text, base);
  } catch {
    throw new Error(`Bad redirect location: ${location}`);
  }
  next.username = '';
  next.password = '';
  return next.toString();
}

function readBody(stream, limit = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    // 'end' may already have fired right after a peek() paused the stream.
    if (stream.readableEnded) {
      resolve(Buffer.alloc(0));
      return;
    }
    const chunks = [];
    let size = 0;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        stream.destroy();
        reject(new Error(`Body exceeds ${limit} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    // A stream paused by peek() does not restart just because a 'data'
    // listener was added; resume explicitly.
    stream.resume();
  });
}

async function fetchText(url, opts = {}) {
  const res = await request(url, opts);
  const buf = await readBody(res.stream, opts.limit);
  return { status: res.status, headers: res.headers, url: res.url, text: buf.toString('utf8') };
}

/**
 * Read at least `n` bytes (or until end) from a readable without losing data.
 * The stream is left paused; continue with pipe()/readBody(). Note that
 * 'end' can still fire after we return, so always check `readableEnded`.
 */
function peek(stream, n) {
  return new Promise((resolve, reject) => {
    if (stream.readableEnded) {
      resolve({ head: Buffer.alloc(0), ended: true });
      return;
    }
    const chunks = [];
    let len = 0;
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    const finish = (ended) => {
      cleanup();
      stream.pause();
      resolve({ head: Buffer.concat(chunks), ended });
    };
    function onData(chunk) {
      chunks.push(chunk);
      len += chunk.length;
      if (len >= n) finish(false);
    }
    function onEnd() {
      finish(true);
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.resume(); // needed when an earlier peek() paused the stream
  });
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

/**
 * Lower-case names, drop empty values and whatever Node would refuse to send:
 * HTTP/2 pseudo headers (":authority") and characters outside Latin-1 (raw
 * nicknames in cookies), which go out as UTF-8 bytes like in a browser.
 */
function lowerKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null || v === '') continue;
    const key = k.toLowerCase();
    if (!HEADER_NAME.test(key)) continue;
    let value = String(v);
    if (/[^\x00-\xff]/.test(value)) value = Buffer.from(value, 'utf8').toString('latin1');
    out[key] = value.replace(/[^\t\x20-\x7e\x80-\xff]/g, '');
  }
  return out;
}

module.exports = { request, readBody, fetchText, peek, lowerKeys, CREDENTIALS, DEFAULT_UA, TV_UA };
