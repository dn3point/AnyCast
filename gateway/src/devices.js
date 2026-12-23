'use strict';
// Registry of every cast target the gateway knows about, regardless of protocol.

const { EventEmitter } = require('node:events');
const net = require('node:net');
const log = require('./util/log');
const { SsdpDiscovery } = require('./discovery/ssdp');
const { MdnsDiscovery } = require('./discovery/mdns');
const { DlnaRenderer, fetchDeviceDescription } = require('./renderers/dlna');
const { ChromecastRenderer } = require('./renderers/chromecast');
const { WebRenderer } = require('./renderers/web');

const STALE_MS = 10 * 60 * 1000;
const RECHECK_MS = 5 * 60 * 1000;

const label = (v) => (typeof v === 'string' && v.trim().slice(0, 80)) || null;

class DeviceManager extends EventEmitter {
  constructor({ webHub, ssdp = true, mdns = true, ssdpTargets = [] } = {}) {
    super();
    this.devices = new Map();
    this.pendingLocations = new Set();
    this.knownLocations = new Map(); // location -> { id, udn as announced }
    this.webHub = webHub;
    this.ssdp = ssdp ? new SsdpDiscovery({ extraTargets: ssdpTargets }) : null;
    this.mdns = mdns ? new MdnsDiscovery() : null;

    if (webHub) {
      webHub.on('online', (c) =>
        this.upsert({
          id: `web:${c.id}`,
          type: 'web',
          name: c.name,
          host: c.host,
          origin: c.origin,
          model: 'Browser receiver',
          renderer: new WebRenderer(webHub, c.id),
        }),
      );
      webHub.on('offline', (id) => this.remove(`web:${id}`));
    }
  }

  start() {
    if (this.ssdp) {
      this.ssdp.on('device', (d) => this.addDlna(d.location, { usn: d.usn }).catch((e) => log.debug('devices', e.message)));
      this.ssdp.on('byebye', ({ usn }) => {
        const udn = udnOf(usn);
        for (const [location, seen] of this.knownLocations) {
          if (udn && (seen.udn === udn || seen.id === `dlna:${udn}`)) {
            this.knownLocations.delete(location);
            this.remove(seen.id);
          }
        }
      });
      this.ssdp.start();
    }
    if (this.mdns) {
      this.mdns.on('device', (d) => this.seenChromecast(d));
      this.mdns.start();
    }
  }

  stop() {
    this.ssdp?.stop();
    this.mdns?.stop();
    for (const d of this.devices.values()) d.renderer?.close?.();
  }

  refresh() {
    this.ssdp?.search();
    this.mdns?.query();
  }

  upsert(device) {
    const existing = this.devices.get(device.id);
    // Names come from the network; anything but a string would break the list.
    const clean = { ...device, name: label(device.name) || '未命名设备' };
    for (const k of ['model', 'manufacturer']) if (k in clean) clean[k] = label(clean[k]);
    const merged = { ...existing, ...clean, manual: Boolean(existing?.manual || device.manual), lastSeen: Date.now() };
    if (existing?.renderer && device.renderer && existing.renderer !== device.renderer) {
      // Keep the live renderer (open Chromecast connection, cached DLNA caps),
      // unless the device moved: a new DHCP lease, or another port after a reboot.
      if (device.type !== 'web' && existing.address === device.address) merged.renderer = existing.renderer;
      else existing.renderer.close?.();
    }
    this.devices.set(device.id, merged);
    if (!existing) {
      log.info('devices', `+ ${merged.type} "${merged.name}" (${merged.host || ''})`);
      this.emit('added', merged);
    }
    return merged;
  }

  /** `force`: the user removes it; discovery may not drop manually added devices. */
  remove(id, { force = false } = {}) {
    const d = this.devices.get(id);
    if (!d || (d.manual && !force)) return;
    d.renderer?.close?.();
    this.devices.delete(id);
    log.info('devices', `- ${d.type} "${d.name}"`);
    this.emit('removed', d);
  }

  async addDlna(location, { manual = false, usn = null } = {}) {
    const seen = this.knownLocations.get(location);
    const known = seen && this.devices.get(seen.id);
    const udn = udnOf(usn);
    // Skip the download for a TV we know, as long as it is still the same one:
    // addresses get reused, and descriptions change with firmware updates.
    // (The announced UDN may be that of a sub-device, so compare like with like.)
    const same = known && known.location === location && (!udn || !seen.udn || udn === seen.udn);
    if (same && !manual && Date.now() - known.checkedAt < RECHECK_MS) {
      seen.udn = seen.udn || udn;
      known.lastSeen = Date.now();
      return known;
    }
    if (known && !manual && seen.ignoredUntil > Date.now()) return known;
    if (this.pendingLocations.has(location)) return null;
    this.pendingLocations.add(location);
    try {
      const desc = await fetchDeviceDescription(location);
      if (!desc.services.AVTransport) throw new Error(`${location} has no AVTransport service`);
      const id = `dlna:${desc.udn || location}`;
      // The same TV announced from a second address (two network cards, or somebody
      // pretending to be it): stay with the first one for as long as it answers.
      const current = this.devices.get(id);
      if (current && !manual && current.location !== location && (await this.answersAs(current))) {
        this.knownLocations.set(location, { id, udn, ignoredUntil: Date.now() + RECHECK_MS });
        current.lastSeen = Date.now();
        return current;
      }
      // Another TV lives at this address now; do not leave the old one pointing here.
      if (known && known.id !== id && known.location === location) this.remove(known.id, { force: true });
      this.knownLocations.set(location, { id, udn });
      return this.upsert({
        id,
        type: 'dlna',
        name: desc.friendlyName,
        manufacturer: desc.manufacturer,
        model: desc.modelName,
        host: new URL(location).hostname,
        location,
        address: desc.services.AVTransport.controlURL,
        checkedAt: Date.now(),
        manual,
        renderer: new DlnaRenderer(desc),
      });
    } finally {
      this.pendingLocations.delete(location);
    }
  }

  async answersAs(device) {
    const desc = await fetchDeviceDescription(device.location, 2000).catch(() => null);
    return Boolean(desc) && `dlna:${desc.udn || device.location}` === device.id;
  }

  /** Announced by mDNS; a changed address only counts once the old one is gone. */
  async seenChromecast(d) {
    const known = this.devices.get(`cast:${d.id || d.host}`);
    if (known && known.address !== `${d.host}:${d.port || 8009}` && (await isListening(known.host, known.port))) {
      known.lastSeen = Date.now();
      return known;
    }
    return this.addChromecast(d);
  }

  addChromecast({ id, name, host, port = 8009, model, manual = false }) {
    const did = `cast:${id || host}`;
    const address = `${host}:${port}`;
    const existing = this.devices.get(did);
    return this.upsert({
      id: did,
      type: 'chromecast',
      name: name || `Chromecast ${host}`,
      model: model || 'Chromecast',
      host,
      port,
      address,
      manual,
      renderer: existing?.address === address ? existing.renderer : new ChromecastRenderer({ host, port }),
    });
  }

  get(id) {
    return this.devices.get(id) || null;
  }

  list() {
    const now = Date.now();
    return [...this.devices.values()]
      .filter((d) => d.manual || d.type === 'web' || now - d.lastSeen < STALE_MS)
      .map(publicDevice)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }
}

function isListening(host, port, timeout = 2000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

const udnOf = (usn) => String(usn || '').split('::')[0] || null;

function publicDevice(d) {
  return {
    id: d.id,
    type: d.type,
    name: d.name,
    model: [d.manufacturer, d.model].filter(Boolean).join(' ') || null,
    host: d.host || null,
    manual: Boolean(d.manual),
  };
}

module.exports = { DeviceManager, publicDevice };
