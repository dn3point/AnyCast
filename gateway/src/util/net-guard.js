'use strict';
// The gateway fetches whatever a web page tells it to. Without a guard, a page
// on the internet could list "http://192.168.1.1/..." or "http://127.0.0.1/..."
// as its video (or hide it inside a playlist) and use the gateway to read
// devices at home. The rule here is the one browsers apply in Local Network
// Access: content that came from the public internet may not lead to private
// addresses. Casting from a page that is itself on the LAN (a NAS) stays allowed.
// Services on the gateway machine that only listen on 127.0.0.1 are nobody
// else's business in either case: whoever may use the gateway could read them.
//
// The check runs on the *resolved* address, at connect time, so a public name
// that resolves to 127.0.0.1 is caught too.

const dns = require('node:dns');
const net = require('node:net');

const V4_PRIVATE = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT, also used by Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  // 198.18.0.0/15 is deliberately absent: Clash / Surge style proxies answer
  // every DNS query from it ("fake-ip"), so blocking it would break all sites.
];

const blocked = new net.BlockList();
for (const [addr, bits] of V4_PRIVATE) blocked.addSubnet(addr, bits, 'ipv4');
blocked.addAddress('::', 'ipv6');
blocked.addAddress('::1', 'ipv6');
blocked.addSubnet('fc00::', 7, 'ipv6');
blocked.addSubnet('fe80::', 10, 'ipv6');
blocked.addSubnet('ff00::', 8, 'ipv6');

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addSubnet('0.0.0.0', 8, 'ipv4');
loopback.addAddress('::', 'ipv6');
loopback.addAddress('::1', 'ipv6');

// Names that cannot exist on the public internet.
const PRIVATE_NAME = /\.(?:local|lan|home|internal|localhost|home\.arpa)$/;

class PrivateAddressError extends Error {
  constructor(host, address) {
    super(`${host} points at a private network address (${address})`);
    this.code = 'EPRIVATE';
    this.userMessage = isLoopbackAddress(address)
      ? '视频地址指向网关这台机器自己（127.0.0.1），已阻止。请改用它在局域网里的 IP'
      : '公网网页给出的视频地址指向内网，已阻止';
  }
}

function stripBrackets(host) {
  return String(host || '').replace(/^\[|\]$/g, '');
}

function inList(list, ip) {
  const family = net.isIP(ip);
  if (family === 4) return list.check(ip, 'ipv4');
  if (family !== 6) return false;
  // IPv4-mapped (::ffff:a.b.c.d, or its hex form ::ffff:7f00:1).
  const mapped = /^(?:0*:)*:?ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(ip);
  if (mapped) {
    if (mapped[1]) return list.check(mapped[1], 'ipv4');
    const hi = parseInt(mapped[2], 16);
    const lo = parseInt(mapped[3], 16);
    return list.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
  }
  return list.check(ip, 'ipv6');
}

const isPrivateAddress = (ip) => inList(blocked, ip);
const isLoopbackAddress = (ip) => inList(loopback, ip);

/**
 * Two halves that belong together: `lookup` (for http.Agent, net.connect) checks
 * what a name resolves to, but is never called for a literal address; that is
 * what `check` is for.
 */
function makeGuard(refuses) {
  return {
    check(host) {
      const h = stripBrackets(host);
      if (net.isIP(h) && refuses(h)) throw new PrivateAddressError(h, h);
    },
    lookup(hostname, options, callback) {
      dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err);
        const usable = addresses.filter((a) => !refuses(a.address));
        if (!usable.length) return callback(new PrivateAddressError(hostname, addresses[0].address));
        if (options.all) return callback(null, usable);
        return callback(null, usable[0].address, usable[0].family);
      });
    },
  };
}

/** For addresses that came from the public internet. */
const publicGuard = makeGuard(isPrivateAddress);
/** For addresses that came from a page on the home network. (The tests' web servers live on 127.0.0.1.) */
const lanGuard = makeGuard((ip) => isLoopbackAddress(ip) && process.env.ANYCAST_ALLOW_LOOPBACK !== '1');

/**
 * Is this address *recognisably* private: a private IP, or a name nobody can
 * register on the internet? Only such pages may lead to private addresses. A
 * public name that merely resolves to one does not count, or evil.example could
 * point itself at the router and lift the guard.
 */
function isPrivateHostUrl(url) {
  let host;
  try {
    host = stripBrackets(new URL(url).hostname).toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  if (net.isIP(host)) return isPrivateAddress(host);
  return !host.includes('.') || PRIVATE_NAME.test(host);
}

// ---- "same site" (who may receive a captured cookie) ------------------------

const SECOND_LEVEL = new Set(['com', 'co', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'idv']);

/**
 * Approximate registrable domain without shipping the Public Suffix List:
 * two labels, or three for "example.com.cn" / "example.co.uk".
 */
function siteOf(hostname) {
  const h = stripBrackets(hostname).toLowerCase().replace(/\.$/, '');
  if (net.isIP(h)) return h;
  const labels = h.split('.');
  if (labels.length <= 2) return h;
  const cc = labels[labels.length - 1].length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]);
  return labels.slice(cc ? -3 : -2).join('.');
}

function sameSite(urlA, urlB) {
  try {
    return siteOf(new URL(urlA).hostname) === siteOf(new URL(urlB).hostname);
  } catch {
    return false;
  }
}

module.exports = {
  PrivateAddressError,
  isPrivateAddress,
  isPrivateHostUrl,
  PRIVATE_NAME,
  makeGuard,
  publicGuard,
  lanGuard,
  siteOf,
  sameSite,
};
