'use strict';
// AnyCast gateway HTTP server: REST API for the phone UI / extension, the
// media relay (/r), the ffmpeg remux endpoint (/t) and the TV web receiver (/tv).

const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const log = require('./util/log');
const { Relay, corsHeaders } = require('./proxy/relay');
const { DeviceManager } = require('./devices');
const { WebReceiverHub } = require('./renderers/web');
const { CastManager, CastError } = require('./cast');
const { extract } = require('./extract');
const { serveTranscode, ffmpegAvailable } = require('./transcode');
const tools = require('./extract/tools');
const { ipv4Interfaces } = require('./discovery/interfaces');
const { PRIVATE_NAME } = require('./util/net-guard');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VERSION = require('../../package.json').version;

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Pages that may call the API besides our own: the browser extension. Ordinary
// web pages may not, or any site the user visits could take over the TV and use
// the gateway to fetch things.
const EXTENSION_ORIGIN = /^(?:chrome|moz|safari-web)-extension:\/\/[\w.-]+$/;

function allowedOrigin(req) {
  const { origin } = req.headers;
  if (!origin) return true; // not a cross-origin browser request
  if (EXTENSION_ORIGIN.test(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false; // "null": sandboxed frames, local files
  }
}

/**
 * DNS rebinding: a hostile site can point its own name at our address and then
 * counts as "same origin". Such a request still carries the site's name in Host,
 * so only accept names that cannot be registered on the public internet.
 */
function allowedHost(req, extra) {
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!host || net.isIP(host)) return true;
  if (!host.includes('.')) return true; // "nas", "localhost"
  return PRIVATE_NAME.test(host) || extra.has(host);
}

function sendJson(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
}

function apiCors(req) {
  const { origin } = req.headers;
  if (!origin || !EXTENSION_ORIGIN.test(origin)) return { Vary: 'Origin' };
  return {
    Vary: 'Origin',
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
}

function sameToken(given, expected) {
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

function readJson(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new CastError('TOO_LARGE', '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new CastError('BAD_JSON', '请求不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, file, cache = 'no-cache') {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'forbidden' });
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': STATIC_TYPES[path.extname(full)] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY', // no click-jacking of the cast button
      'Referrer-Policy': 'no-referrer',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

/**
 * What the TV page needs when a token is set: eight digits, because they are typed
 * with a remote control and stay visible in the living room. They only allow being
 * a TV, and (scrypt) make a poor starting point for guessing the token.
 */
function receiverCode(token) {
  const n = crypto.scryptSync(token, 'anycast-receiver', 6).readUIntBE(0, 6);
  return String(n % 1e8).padStart(8, '0');
}

function createGateway(options = {}) {
  const port = Number(options.port ?? 8090);
  const token = options.token || null;
  const tvCode = token && receiverCode(token);
  const defaultHost = () => ipv4Interfaces()[0]?.address || '127.0.0.1';

  const relay = new Relay();
  const webHub = new WebReceiverHub();
  const devices = new DeviceManager({
    webHub,
    ssdp: options.discovery !== false,
    mdns: options.discovery !== false,
    ssdpTargets: options.ssdpTargets || [],
  });
  const casts = new CastManager({
    devices,
    relay,
    port,
    defaultHost,
    advertise: options.advertiseHost,
    watch: options.watch,
    reencode: options.reencode !== false,
  });
  const extraHosts = new Set([os.hostname(), options.advertiseHost?.replace(/:\d+$/, ''), ...(options.allowHosts || [])].filter(Boolean).map((h) => h.toLowerCase()));

  const authorized = (req, url) => {
    if (!token) return true;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    // EventSource (the TV page) cannot set headers, hence the query parameter.
    const given = bearer ? bearer[1] : url.searchParams.get('token') || '';
    const isTv = url.pathname.startsWith('/api/receivers/');
    return sameToken(given, token) || (isTv && sameToken(given.replace(/\s/g, ''), tvCode));
  };

  async function api(req, res, url, parts) {
    const route = `${req.method} /${parts.join('/')}`;
    // Requiring JSON means a cross-site form or beacon cannot even get here.
    const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'];
    if (hasBody && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      throw new CastError('BAD_JSON', '请求体必须是 application/json');
    }
    const body = req.method === 'POST' ? await readJson(req) : {};

    if (route === 'GET /api/info') {
      return sendJson(res, 200, {
        name: 'AnyCast',
        version: VERSION,
        addresses: ipv4Interfaces().map((a) => `http://${a.address}:${server.address()?.port ?? port}`),
        features: {
          ffmpeg: ffmpegAvailable(),
          ytdlp: tools.ytdlpAvailable(),
          headless: tools.headlessAvailable(),
        },
        auth: Boolean(token),
        receiverCode: tvCode,
      });
    }
    if (route === 'GET /api/devices') return sendJson(res, 200, { devices: devices.list() });
    if (route === 'POST /api/devices/refresh') {
      devices.refresh();
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/devices') {
      // Manual add: { location } for DLNA or { type:'chromecast', host, port, name }.
      if (body.location) {
        const d = await devices.addDlna(String(body.location), { manual: true });
        return sendJson(res, 200, { device: d && { id: d.id, name: d.name, type: d.type } });
      }
      if (body.type === 'chromecast' && /^[\w.:-]{1,253}$/.test(body.host || '')) {
        const chromecastPort = Number(body.port) || 8009;
        const d = devices.addChromecast({ host: body.host, port: chromecastPort, name: body.name, manual: true });
        return sendJson(res, 200, { device: { id: d.id, name: d.name, type: d.type } });
      }
      throw new CastError('BAD_DEVICE', '需要 location（DLNA 描述地址）或 {type:"chromecast", host}');
    }
    if (route === 'POST /api/devices/remove') {
      devices.remove(String(body.id), { force: true });
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/extract') {
      const result = await extract(body);
      return sendJson(res, 200, result);
    }
    if (route === 'POST /api/cast') {
      const session = await casts.cast({ deviceId: body.deviceId, media: body.media, mode: body.mode || 'auto' });
      return sendJson(res, 200, { session });
    }
    if (route === 'GET /api/sessions') return sendJson(res, 200, { sessions: casts.list() });
    if (parts[1] === 'sessions' && parts[2]) {
      if (req.method === 'GET' && parts.length === 3) return sendJson(res, 200, await casts.status(parts[2]));
      if (req.method === 'POST' && parts[3] === 'control') {
        return sendJson(res, 200, await casts.control(parts[2], body.action, body.value));
      }
    }
    if (route === 'GET /api/receivers/check') return sendJson(res, 200, { ok: true }); // is the code right?
    if (route === 'GET /api/receivers/events') {
      webHub.connect(req, res, { id: url.searchParams.get('id'), name: url.searchParams.get('name') });
      return undefined;
    }
    if (req.method === 'POST' && parts[1] === 'receivers' && parts[3] === 'status') {
      const ok = webHub.updateStatus(parts[2], body);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
    return sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://gateway');
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    // Raw (still percent-encoded) segments – the relay needs them verbatim.
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      const isApi = parts[0] === 'api';
      if (!allowedHost(req, extraHosts)) {
        sendJson(res, 403, { error: `不接受通过域名 ${req.headers.host} 访问，请用 IP 打开，或启动时加 --allow-host`, code: 'BAD_HOST' });
        return;
      }
      if (isApi) {
        if (!allowedOrigin(req)) {
          sendJson(res, 403, { error: '其他网页不能调用网关', code: 'BAD_ORIGIN' });
          return;
        }
        for (const [k, v] of Object.entries(apiCors(req))) res.setHeader(k, v);
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...(isApi ? {} : corsHeaders()), 'Access-Control-Max-Age': '600' });
        res.end();
        return;
      }
      if (parts[0] === 'r') {
        await relay.handle(req, res, parts.slice(1), url.search.slice(1));
        return;
      }
      if (parts[0] === 't' && parts[1]) {
        const s = casts.sessions.get(parts[1]);
        if (!s || !s.job) {
          res.writeHead(404);
          res.end();
          return;
        }
        s.lastActivity = Date.now();
        serveTranscode(req, res, s.job, Math.max(0, Number(url.searchParams.get('ss')) || 0));
        return;
      }
      if (isApi) {
        if (!authorized(req, url)) return sendJson(res, 401, { error: '需要访问令牌', code: 'UNAUTHORIZED' });
        await api(req, res, url, parts);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      if (parts.length === 0) return serveStatic(req, res, 'index.html');
      if (parts[0] === 'tv') return serveStatic(req, res, 'receiver.html');
      if (parts[0] === 'static' && parts.length === 2) return serveStatic(req, res, parts[1]);
      if (parts[0] === 'static' && parts[1] === 'vendor' && parts.length === 3) {
        return serveStatic(req, res, `vendor/${parts[2]}`, 'public, max-age=31536000, immutable'); // versioned names
      }
      if (parts[0] === 'manifest.webmanifest') return serveStatic(req, res, 'manifest.webmanifest');
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      const status = err instanceof CastError ? 400 : 500;
      if (status === 500) log.error('http', err.stack || err.message);
      else log.info('http', `${req.method} ${url.pathname}: ${err.code} ${err.message}`);
      if (!res.headersSent) sendJson(res, status, { error: err.message, code: err.code || 'INTERNAL' });
      else res.destroy();
    }
  });
  server.keepAliveTimeout = 65000;

  return {
    server,
    receiverCode: tvCode,
    relay,
    devices,
    casts,
    webHub,
    get port() {
      return server.address()?.port ?? port;
    },
    listen(host = options.host || '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const bound = server.address();
          casts.port = bound.port;
          if (!/^(?:0\.0\.0\.0|::)$/.test(bound.address)) casts.localHost = bound.address;
          if (options.discovery !== false) devices.start();
          resolve(server.address());
        });
      });
    },
    async close() {
      casts.close();
      devices.stop();
      relay.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

module.exports = { createGateway };
