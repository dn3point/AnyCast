'use strict';
// Forward proxy for the headless browser, reachable from this machine only.
//
// A web page we open in Chromium runs its own scripts, right inside the home
// network. Looking at the URLs it requests is not enough: a request may be
// redirected, and a public name may resolve to a private address. Only the side
// that opens the connection knows where it really goes, so Chromium gets no
// network of its own and every connection is made (or refused) here.

const http = require('node:http');
const net = require('node:net');

/**
 * @param {{check:(host:string)=>void, lookup:Function}} guard see net-guard.js
 * @returns {Promise<{url:string, refused:string[], close:()=>Promise<void>}>}
 */
function startGuardProxy(guard) {
  const refused = [];
  const allow = (host) => {
    try {
      guard.check(host); // literal addresses never reach `lookup`
      return true;
    } catch {
      refused.push(host);
      return false;
    }
  };
  const note = (host, err) => {
    if (err.code === 'EPRIVATE') refused.push(host);
  };

  // Plain http arrives as "GET http://host/path".
  const server = http.createServer((req, res) => {
    let u;
    try {
      u = new URL(req.url);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    if (u.protocol !== 'http:' || !allow(u.hostname)) {
      res.writeHead(403);
      return res.end();
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    const up = http.request(u, { method: req.method, headers, lookup: guard.lookup, agent: false }, (r) => {
      res.writeHead(r.statusCode, r.rawHeaders);
      r.pipe(res);
      r.on('error', () => res.destroy());
    });
    up.on('error', (err) => {
      note(u.hostname, err);
      if (res.headersSent) return res.destroy();
      res.writeHead(502);
      return res.end();
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
    return undefined;
  });

  // https and WebSockets arrive as "CONNECT host:port".
  const tunnels = new Set();
  server.on('connect', (req, client, head) => {
    const m = /^(.+):(\d+)$/.exec(req.url);
    const host = m && m[1].replace(/^\[|\]$/g, '');
    client.on('error', () => client.destroy());
    if (!host || !allow(host)) return client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const up = net.connect({ host, port: Number(m[2]), lookup: guard.lookup });
    tunnels.add(client);
    client.on('close', () => {
      tunnels.delete(client);
      up.destroy();
    });
    up.on('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on('error', (err) => {
      note(host, err);
      client.end(up.bytesRead ? undefined : 'HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    up.on('close', () => client.end());
    return undefined;
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        refused,
        close: () => {
          for (const s of tunnels) s.destroy();
          server.closeAllConnections();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

module.exports = { startGuardProxy };
