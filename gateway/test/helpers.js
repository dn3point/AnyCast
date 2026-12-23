'use strict';
const http = require('node:http');
const { createGateway } = require('../src/server');
const log = require('../src/util/log');

// The web servers in these tests live on 127.0.0.1, which is off limits otherwise.
process.env.ANYCAST_ALLOW_LOOPBACK ??= '1';

log.setLevel(process.env.ANYCAST_LOG || 'warn');

async function startGateway(opts = {}) {
  const gw = createGateway({ port: 0, discovery: false, advertiseHost: '127.0.0.1', ...opts });
  await gw.listen('127.0.0.1');
  const base = `http://127.0.0.1:${gw.port}`;
  const api = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, body: json };
  };
  return { gw, base, api };
}

/** Throw-away HTTP server; returns its base URL and the requests it saw. */
function serve(handler) {
  return new Promise((resolve) => {
    const hits = [];
    const server = http.createServer((req, res) => {
      hits.push({ url: req.url, method: req.method, headers: req.headers });
      handler(req, res, hits);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        port,
        hits,
        close: () => {
          server.closeAllConnections();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`condition not met within ${ms} ms: ${fn}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

module.exports = { startGateway, serve, until };
