/*
 * AnyCast bookmarklet. Served as a template: the phone UI replaces __GATEWAY__,
 * strips comments and joins lines into a javascript: URL. Keep every statement
 * terminated with a semicolon and never rely on line breaks.
 *
 * It cannot see the page's earlier requests directly, so it collects:
 *  - Resource Timing entries (every URL the page already fetched, incl. m3u8);
 *    while the sheet is open it keeps listening, so pressing play *after*
 *    opening it works too (and the 250-entry limit of the list does not matter)
 *  - .m4s files read more than once: picture / sound tracks of their own
 *  - <video>/<source> src (non-blob), plus same-origin iframes recursively
 *  - stream URLs embedded in the HTML / inline scripts
 *  - cross-origin iframe URLs (the gateway extracts those server-side)
 *  - document.cookie, UA, title; and whether a <video> uses EME (DRM)
 * Its button opens the gateway with the data in the URL fragment (a top-level
 * navigation is allowed from HTTPS pages, unlike fetch() to an http:// LAN
 * address, which is mixed content or needs a permission, depending on the browser).
 *
 * Styles are set through .style, which strict Content-Security-Policies allow;
 * a style attribute would be dropped.
 */
(function () {
var GW = '__GATEWAY__';
var RE = /\.(m3u8|mpd|mp4|m4v|webm|flv|mov|mkv)(\?|#|$)/i;
var seen = {};
var reads = {};
var list = [];
var frames = [];
var observers = [];
var drm = false;
function add(u, how) {
  if (!u || typeof u !== 'string' || /^(blob|data|about):/i.test(u)) { return; }
  try { u = new URL(u, location.href).href; } catch (e) { return; }
  if (seen[u]) { return; }
  seen[u] = 1;
  list.push({ url: u, how: how });
}
function note(u) {
  if (RE.test(u) || /[?&](type|format)=m3u8/i.test(u)) { add(u, 'perf'); }
  else if (/\.m4s(\?|#|$)/i.test(u)) {
    reads[u] = (reads[u] || 0) + 1;
    if (reads[u] === 2) { add(u, 'track'); }
  }
}
function scanVideos(d) {
  var vids = d.querySelectorAll('video,audio,source');
  for (var j = 0; j < vids.length; j++) {
    var v = vids[j];
    add(v.currentSrc || v.src || v.getAttribute('data-src'), 'dom');
    if (v.mediaKeys) { drm = true; }
  }
}
function scan(win, depth) {
  var d;
  try { d = win.document; } catch (e) { return; }
  try {
    var entries = win.performance.getEntriesByType('resource');
    for (var i = 0; i < entries.length; i++) { note(entries[i].name); }
    var po = new win.PerformanceObserver(function (l) {
      l.getEntries().forEach(function (e) { note(e.name); });
      scanVideos(d);
      render();
    });
    po.observe({ entryTypes: ['resource'] });
    observers.push(po);
  } catch (e) {}
  scanVideos(d);
  try {
    var html = d.documentElement.innerHTML.replace(/\\\//g, '/').replace(/\\u002[fF]/g, '/');
    var m = html.match(/https?:\/\/[^"'\s<>\\()]+?\.(m3u8|mpd|mp4)(\?[^"'\s<>\\()]*)?/gi) || [];
    for (var k = 0; k < m.length && k < 40; k++) { add(m[k].replace(/&amp;/g, '&'), 'html'); }
  } catch (e) {}
  var ifr = d.querySelectorAll('iframe');
  for (var f = 0; f < ifr.length; f++) {
    var w = null;
    try { w = ifr[f].contentWindow; if (!w.document) { w = null; } } catch (e) { w = null; }
    if (w && depth < 3) { scan(w, depth + 1); }
    else if (ifr[f].src && /^https?:/.test(ifr[f].src)) { frames.push(ifr[f].src); }
  }
}
/* Newest first: on single-page sites the older ones belong to the previous video. */
function weight(c) { return /\.(m3u8|mpd)(\?|#|$)|=m3u8/i.test(c.url) ? 0 : 1; }
function link() {
  var cands = list.slice().reverse().sort(function (x, y) { return weight(x) - weight(y); }).slice(0, 30);
  var payload = { v: 1, page: location.href, title: document.title, ua: navigator.userAgent, cookie: document.cookie, cands: cands, frames: frames.slice(0, 8), drm: drm };
  return GW + '/#p=' + btoa(unescape(encodeURIComponent(JSON.stringify(payload)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function el(tag, css, text) {
  var n = document.createElement(tag);
  n.style.cssText = css;
  if (text) { n.textContent = text; }
  return n;
}
function close() {
  observers.forEach(function (o) { o.disconnect(); });
  if (box.parentNode) { box.parentNode.removeChild(box); }
}
function render() {
  h.textContent = list.length ? ('AnyCast：找到 ' + list.length + ' 个视频地址') : 'AnyCast：还没找到视频地址';
  p.textContent = drm ? '注意：此页面使用 DRM 加密，可能无法投屏。' : (list.length ? '点下方按钮，在 AnyCast 里选择电视即可投屏。' : '请现在点播放，找到后这里会自动更新；也可以直接交给网关解析。');
  a.href = link();
}
var old = document.getElementById('anycast-sheet');
if (old) { if (old.anycastClose) { old.anycastClose(); } else { old.parentNode.removeChild(old); } }
var box = el('div', 'position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;background:#fff;color:#15201d;border-radius:16px;box-shadow:0 8px 32px rgba(0,0,0,.35);padding:16px;font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:520px;margin:0 auto;');
box.id = 'anycast-sheet';
box.anycastClose = close;
var h = el('div', 'font-weight:700;font-size:16px;margin-bottom:4px;');
var p = el('div', 'color:#5d6b67;font-size:13px;margin-bottom:12px;');
var a = el('a', 'display:block;text-align:center;background:#0f766e;color:#fff;text-decoration:none;font-weight:600;border-radius:12px;padding:12px;', '打开 AnyCast 投屏');
a.target = '_blank';
a.rel = 'noopener';
var c = el('button', 'display:block;width:100%;margin-top:8px;background:none;border:0;color:#5d6b67;font-size:14px;padding:6px;', '关闭');
c.onclick = close;
scan(window, 0);
render();
var zoom = window.innerWidth / (screen.width || window.innerWidth);
if (zoom > 1.3) { box.style.zoom = String(Math.min(zoom, 4)); }
box.appendChild(h);
box.appendChild(p);
box.appendChild(a);
box.appendChild(c);
document.body.appendChild(box);
})();
