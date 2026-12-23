/*
 * AnyCast background worker.
 *
 * webRequest is the most reliable sniffer we have: it sees every request the
 * page makes (including from workers and cross-origin iframes) together with
 * the exact request headers (Referer, Origin, Cookie, Authorization, custom
 * X-* tokens). Those headers are what the gateway relay replays so the TV can
 * play hot-link-protected streams.
 *
 * Safari has no webRequest for this kind of extension; there the page-world
 * sniffer is the only source and cookies are looked up when casting.
 */
'use strict';

var ext = globalThis.browser || globalThis.chrome;

var URL_RE = /\.(m3u8|mpd|mp4|m4v|webm|flv|mov|mkv)(\?|#|$)|[?&](type|format)=m3u8/i;
var SEGMENT_RE = /\.(ts|m4s|aac|vtt|key|jpg|jpeg|png|gif|webp)(\?|#|$)/i;
var TRACK_RE = /\.(m4s|m4a)(\?|#|$)/i;
var MANIFEST_CT = /mpegurl|dash\+xml/i;
var VIDEO_CT = /^video\/(?!mp2t|iso\.segment)/i;
var MEDIA_CT = /^(video|audio)\/|mpegurl|dash\+xml|octet-stream|mp2t/i;
var KEEP_HEADERS = /^(referer|origin|cookie|user-agent|authorization|x-[\w-]+)$/i;
var MAX_ITEMS = 40;
var MAX_HOSTS = 12;
var MIN_TRACK_BYTES = 1024 * 1024;

var tabs = new Map(); // tabId -> { page, title, drm, mse, epoch, items: [], hosts: {} }
var pendingHeaders = new Map(); // requestId -> headers

function newTab(page) {
  // epoch counts in-page navigations: single-page sites open the next video
  // without loading a new document.
  return { page: page || null, title: null, drm: null, mse: false, epoch: 0, items: [], hosts: {}, segments: {}, count: 0 };
}

function tabState(tabId) {
  var t = tabs.get(tabId);
  if (!t) {
    t = newTab();
    tabs.set(tabId, t);
  }
  return t;
}

function classify(url, ct) {
  if (MANIFEST_CT.test(ct || '')) return /dash/i.test(ct) ? 'dash' : 'hls';
  if (/\.m3u8?(\?|#|$)|[?&](type|format)=m3u8/i.test(url)) return 'hls';
  if (/\.mpd(\?|#|$)/i.test(url)) return 'dash';
  if (VIDEO_CT.test(ct || '') && !SEGMENT_RE.test(url)) return 'progressive';
  if (URL_RE.test(url) && !SEGMENT_RE.test(url)) return 'progressive';
  return null;
}

/** "/v/seg-12.mp4" -> "/v/seg-#.mp4" */
function pattern(url) {
  return url.split(/[?#]/)[0].replace(/\d+/g, '#');
}

/**
 * Streams may be cut into files called seg-1.mp4, seg-2.mp4 ... Once a manifest is
 * known and such a series shows up, it is one film and not dozens.
 */
function isSegment(t, item) {
  if (item.kind !== 'progressive' || !t.items.some(function (i) { return i.kind === 'hls' || i.kind === 'dash'; })) return false;
  var p = pattern(item.url);
  if (t.segments[p]) return true;
  var series = t.items.filter(function (i) { return i.kind === 'progressive' && i.url !== item.url && pattern(i.url) === p; });
  if (series.length < 2) return false;
  t.segments[p] = 1;
  t.items = t.items.filter(function (i) { return series.indexOf(i) < 0; });
  return true;
}

/**
 * Live players may ask for "live.m3u8?t=1", "live.m3u8?t=2" ... forever. Keep the
 * first two (often the main playlist and one quality) and the latest two.
 */
function thinOut(t, item) {
  if (item.kind !== 'hls' && item.kind !== 'dash') return;
  var path = item.url.split(/[?#]/)[0];
  var same = t.items.filter(function (i) { return i.kind === item.kind && i.url.split(/[?#]/)[0] === path; });
  if (same.length > 4) t.items.splice(t.items.indexOf(same[2]), 1);
}

function addItem(tabId, item) {
  var t = tabState(tabId);
  if (isSegment(t, item)) return;
  item.ts = item.first = Date.now();
  item.epoch = t.epoch;
  var existing = t.items.find(function (i) { return i.url === item.url; });
  if (existing) {
    // Prefer network-captured details over page-script guesses, and fresh
    // headers over old ones (tokens and cookies get renewed).
    if (item.how === 'network') existing.how = 'network';
    ['headers', 'kind', 'mime', 'size', 'master', 'scripted'].forEach(function (k) {
      if (item[k] && (k === 'headers' || !existing[k])) existing[k] = item[k];
    });
    existing.ts = item.ts;
    existing.epoch = item.epoch;
    persist();
    return;
  }
  t.items.push(item);
  thinOut(t, item);
  // Full: the least likely candidate goes, never simply the oldest (that is the manifest).
  if (t.items.length > MAX_ITEMS) {
    var ranked = rank(t);
    var worst = ranked[ranked.length - 1];
    t.items = t.items.filter(function (i) { return i !== worst; });
  }
  updateBadge(tabId);
  persist();
}

/** The CDN often sits on another host with its own cookies; keep those apart. */
function rememberHost(tabId, url, headers) {
  var host;
  try { host = new URL(url).host; } catch (e) { return; }
  var hosts = tabState(tabId).hosts;
  delete hosts[host]; // re-insert as the newest
  hosts[host] = headers;
  var names = Object.keys(hosts);
  if (names.length > MAX_HOSTS) delete hosts[names[0]];
}

function rank(t) {
  var hasManifest = t.items.some(function (i) { return i.epoch === t.epoch && (i.kind === 'hls' || i.kind === 'dash'); });
  var score = function (i) {
    var s = { hls: 40, dash: 30, progressive: 20 }[i.kind] || 10;
    if (i.epoch === t.epoch) s += 100; // belongs to the video on screen now
    if (i.master) s += 8;
    // Files loaded by a script next to a playlist are its pieces, whatever they are called.
    if (hasManifest && i.scripted && i.kind === 'progressive') s -= 25;
    if (i.how === 'network') s += 5;
    if (i.size && i.size < 2 * 1024 * 1024 && i.kind === 'progressive') s -= 20;
    if (/\b(ad|ads|advert|preroll)\b/i.test(i.url)) s -= 30;
    if (/master|playlist/i.test(i.url)) s += 3;
    return s;
  };
  return t.items
    .filter(function (i) { return i.kind; })
    .slice()
    .sort(function (a, b) {
      // Of several films the latest one counts (after the advert). Of several plain
      // playlists the first: players load the main one before its parts.
      return score(b) - score(a) || (a.master && b.master ? b.first - a.first : a.first - b.first);
    });
}

function updateBadge(tabId) {
  var t = tabs.get(tabId);
  var n = t ? rank(t).length : 0;
  try {
    ext.action.setBadgeBackgroundColor({ tabId: tabId, color: t && t.drm ? '#b45309' : '#0f766e' });
    ext.action.setBadgeText({ tabId: tabId, text: n ? String(n) : '' });
  } catch (e) { /* tab gone */ }
  if (t && n && t.count !== n) {
    t.count = n;
    var p = ext.tabs.sendMessage(tabId, { type: 'anycast:count', count: n }, { frameId: 0 });
    if (p && p.catch) p.catch(function () {}); // no content script there (yet)
  }
}

// ---- persistence across service-worker restarts (Chrome MV3) ----
// The browser stops an idle worker and starts it again *because of* an event,
// so events must wait until the earlier findings are back.
var persistTimer = null;
function persist() {
  if (!ext.storage || !ext.storage.session) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(function () {
    var obj = {};
    tabs.forEach(function (v, k) { obj[k] = v; });
    ext.storage.session.set({ tabs: obj }).catch(function () {});
  }, 300);
}

var restored = false;
var waiting = [];
function whenRestored(fn) {
  if (restored) fn(); else waiting.push(fn);
}
(ext.storage && ext.storage.session ? ext.storage.session.get('tabs') : Promise.resolve(null))
  .catch(function () { return null; })
  .then(function (r) {
    var saved = (r && r.tabs) || {};
    Object.keys(saved).forEach(function (k) { tabs.set(Number(k), Object.assign(newTab(), saved[k])); });
    restored = true;
    waiting.splice(0).forEach(function (fn) { fn(); });
  });

// ---- webRequest sniffing ----
var filter = { urls: ['<all_urls>'] };

function onBeforeSendHeaders(details) {
  if (details.tabId < 0) return;
  if (details.type === 'main_frame') {
    tabs.set(details.tabId, newTab(details.url));
    updateBadge(details.tabId);
    persist();
    return;
  }
  if (details.type === 'image' || details.type === 'stylesheet' || details.type === 'font' || details.type === 'script') return;
  var headers = {};
  (details.requestHeaders || []).forEach(function (h) {
    if (KEEP_HEADERS.test(h.name)) headers[h.name.toLowerCase()] = h.value;
  });
  pendingHeaders.set(details.requestId, headers);
}

function onHeadersReceived(details) {
  if (details.tabId < 0) return;
  var headers = pendingHeaders.get(details.requestId);
  pendingHeaders.delete(details.requestId);
  if (details.statusCode >= 400) return;
  var ct = '';
  var size = 0;
  (details.responseHeaders || []).forEach(function (h) {
    var n = h.name.toLowerCase();
    if (n === 'content-type') ct = h.value || '';
    if (n === 'content-range') size = Number(String(h.value).split('/')[1]) || size;
    if (n === 'content-length' && !size) size = Number(h.value) || 0;
  });
  var frameUrl = details.documentUrl || details.frameUrl || null;
  var kind = classify(details.url, ct);
  // A big file read in ranges is a picture or sound track of its own; the
  // gateway looks inside and joins the two.
  if (!kind && details.statusCode === 206 && size >= MIN_TRACK_BYTES && TRACK_RE.test(details.url)) kind = 'progressive';
  if (headers && (kind || SEGMENT_RE.test(details.url) || MEDIA_CT.test(ct))) rememberHost(details.tabId, details.url, headers);
  if (!kind) return;
  addItem(details.tabId, {
    url: details.url,
    kind: kind,
    mime: ct.split(';')[0] || null,
    headers: headers || null, // exact: a missing Referer is missing on purpose
    frameUrl: frameUrl,
    size: size || null,
    scripted: details.type === 'xmlhttprequest',
    how: 'network',
  });
}

function cleanup(details) {
  pendingHeaders.delete(details.requestId);
}

function later(fn) {
  return function (details) { whenRestored(function () { fn(details); }); };
}

if (ext.webRequest && ext.webRequest.onBeforeSendHeaders) {
  try {
    // Chrome needs 'extraHeaders' to expose Cookie / Referer.
    ext.webRequest.onBeforeSendHeaders.addListener(later(onBeforeSendHeaders), filter, ['requestHeaders', 'extraHeaders']);
  } catch (e) {
    ext.webRequest.onBeforeSendHeaders.addListener(later(onBeforeSendHeaders), filter, ['requestHeaders']);
  }
  ext.webRequest.onHeadersReceived.addListener(later(onHeadersReceived), filter, ['responseHeaders']);
  ext.webRequest.onErrorOccurred.addListener(later(cleanup), filter);
  ext.webRequest.onCompleted.addListener(later(cleanup), filter);
}

ext.tabs.onRemoved.addListener(later(function (tabId) {
  tabs.delete(tabId);
  persist();
}));

var withoutHash = function (u) { return String(u || '').split('#')[0]; };
ext.tabs.onUpdated.addListener(function (tabId, change) {
  if (!change.url) return;
  whenRestored(function () {
    var t = tabs.get(tabId);
    if (!t || withoutHash(t.page) === withoutHash(change.url)) return;
    t.page = change.url; // history.pushState(): same document, next video
    t.title = null;
    t.epoch++;
    persist();
  });
});

// ---- messages from content scripts / popup ----
ext.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg.type !== 'string') return undefined;
  var tabId = sender.tab ? sender.tab.id : msg.tabId;

  if (msg.type === 'anycast:found' && tabId != null) {
    whenRestored(function () {
      var t = tabState(tabId);
      if (msg.isTop) {
        t.page = msg.frameUrl || t.page;
        if (msg.title) t.title = msg.title;
      }
      if (msg.drm) t.drm = msg.drm;
      if (msg.mse) t.mse = true;
      (msg.items || []).forEach(function (i) {
        var kind = i.kind || classify(i.url, '');
        if (!kind) return;
        addItem(tabId, { url: i.url, kind: kind, headers: null, frameUrl: msg.frameUrl, how: i.how || 'page', scripted: i.how === 'fetch' || i.how === 'xhr', master: i.master || undefined });
      });
      updateBadge(tabId);
      persist();
    });
    return undefined;
  }

  if (msg.type === 'anycast:getTab') {
    whenRestored(function () {
      var st = tabs.get(msg.tabId) || newTab();
      var list = rank(st).map(function (i) { return Object.assign({ earlier: i.epoch !== st.epoch }, i); });
      sendResponse({ page: st.page, title: st.title, drm: st.drm, mse: st.mse, items: list, hosts: st.hosts });
    });
    return true;
  }

  if (msg.type === 'anycast:openPanel' && tabId != null) {
    ext.tabs.create({ url: ext.runtime.getURL('popup.html?tab=' + tabId), index: sender.tab ? sender.tab.index + 1 : undefined });
    return undefined;
  }
  return undefined;
});
