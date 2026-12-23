'use strict';
// One UDP socket per IPv4 interface, kept in step with the interfaces that exist
// *now*: a Raspberry Pi starts us before Wi-Fi has an address, a laptop changes
// networks. Every search re-checks, so discovery recovers without a restart.

const dgram = require('node:dgram');
const os = require('node:os');
const log = require('../util/log');

function ipv4Interfaces() {
  let all;
  try {
    all = os.networkInterfaces();
  } catch {
    return []; // Android denies this to some builds of Node
  }
  const out = [];
  for (const [name, addrs] of Object.entries(all)) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address, netmask: a.netmask });
    }
  }
  return out;
}

class InterfaceSockets {
  constructor({ name, onMessage, onReady, interfaces = ipv4Interfaces }) {
    Object.assign(this, { name, onMessage, onReady, interfaces });
    this.open = new Map(); // address -> socket
  }

  addresses() {
    return [...this.open.keys()];
  }

  /** Open sockets for new addresses (onReady runs for each), close vanished ones. */
  sync() {
    const found = this.interfaces().map((i) => i.address);
    const wanted = new Set(found.length ? found : ['0.0.0.0']);
    for (const address of this.addresses()) if (!wanted.has(address)) this.drop(address);
    for (const address of wanted) if (!this.open.has(address)) this.add(address);
  }

  add(address) {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.open.set(address, sock);
    sock.on('message', this.onMessage);
    sock.on('error', (err) => {
      log.debug(this.name, `socket ${address}: ${err.message}`);
      if (this.open.get(address) === sock) this.drop(address);
    });
    sock.bind(0, address, () => {
      sock.ready = true;
      try {
        if (address !== '0.0.0.0') sock.setMulticastInterface(address);
        this.onReady(sock, address);
      } catch (err) {
        log.debug(this.name, `${address}: ${err.message}`);
      }
    });
  }

  /** Run `fn` on every socket that was already open; new ones start by themselves. */
  each(fn) {
    const before = [...this.open.values()].filter((s) => s.ready);
    this.sync();
    for (const sock of before) {
      try {
        fn(sock);
      } catch {
        /* closed meanwhile */
      }
    }
  }

  drop(address) {
    const sock = this.open.get(address);
    this.open.delete(address);
    try {
      sock?.close();
    } catch {
      /* already closed */
    }
  }

  close() {
    for (const address of this.addresses()) this.drop(address);
  }
}

module.exports = { ipv4Interfaces, InterfaceSockets };
