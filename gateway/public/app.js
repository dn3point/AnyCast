/* AnyCast phone UI – plain JS, no build step. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var state = {
    devices: [],
    deviceId: null,
    candidates: [],
    candidateIndex: -1,
    pageUrl: null,
    title: null,
    session: null,
    pollTimer: null,
    seeking: false,
    token: null,
  };

  // ---------- storage (best effort) ----------
  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem('anycast.' + key);
      if (value === null) localStorage.removeItem('anycast.' + key);
      else localStorage.setItem('anycast.' + key, value);
    } catch (e) { /* private mode */ }
    return null;
  }

  // ---------- api ----------
  function api(method, path, body) {
    var headers = {};
    var token = state.token;
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    return fetch(path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (json) {
          // Ask for the token once, then carry on with whatever was under way.
          if (res.status === 401 && (state.token !== token || askToken())) return api(method, path, body);
          if (!res.ok) {
            var err = new Error(json.error || ('HTTP ' + res.status));
            err.code = json.code;
            throw err;
          }
          return json;
        });
      });
  }

  var toastTimer = null;
  function toast(msg, warn, ms) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (warn ? ' warn' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, ms || (warn ? 7000 : 3000));
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'class') node.className = attrs[k];
      else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), attrs[k]);
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function radioItem(opts) {
    var item = el('div', {
      class: 'item' + (opts.warn ? ' drm' : ''),
      role: 'radio',
      tabindex: '0',
      'aria-checked': opts.checked ? 'true' : 'false',
      onclick: opts.onSelect,
      onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); opts.onSelect(); } },
    }, [
      el('span', { class: 'icon', 'aria-hidden': 'true', text: opts.icon }),
      el('div', { class: 'main' }, [
        el('div', { class: 'name', text: opts.name }),
        el('div', { class: 'meta', text: opts.meta || '' }),
      ]),
      opts.badge ? el('span', { class: 'badge' + (opts.warn ? ' warn' : ''), text: opts.badge }) : null,
      opts.onRemove ? el('button', {
        class: 'ghost', type: 'button', 'aria-label': '移除 ' + opts.name, text: '移除',
        onclick: function (e) { e.stopPropagation(); opts.onRemove(); },
        onkeydown: function (e) { e.stopPropagation(); },
      }) : null,
    ]);
    return item;
  }

  // ---------- gateway info ----------
  function loadInfo() {
    api('GET', '/api/info').then(function (info) {
      var f = info.features || {};
      var box = $('features');
      box.innerHTML = '';
      [['ffmpeg', '转封装'], ['ytdlp', 'yt-dlp'], ['headless', '深度解析']].forEach(function (p) {
        box.appendChild(el('span', { class: f[p[0]] ? 'on' : '', title: f[p[0]] ? '已启用' : '未安装', text: p[1] }));
      });
      $('tvUrl').textContent = location.origin + '/tv';
      $('tvCode').hidden = !info.receiverCode;
      $('tvCode').querySelector('code').textContent = info.receiverCode || '';
      state.canDig = Boolean(f.ytdlp || f.headless);
    }).catch(function () {});
  }

  function askToken() {
    if (state.tokenRefused) return false;
    var t = window.prompt(state.token ? '访问令牌不对，请重新输入：' : '网关启用了访问令牌，请输入：');
    state.tokenRefused = !t;
    if (t) {
      state.token = t.trim();
      store('token', state.token);
    }
    return Boolean(t);
  }

  // ---------- devices ----------
  var ICONS = { dlna: '📺', chromecast: '📡', web: '🌐' };
  var TYPE_NAMES = { dlna: 'DLNA', chromecast: 'Chromecast', web: '电视浏览器' };

  function loadDevices() {
    return api('GET', '/api/devices').then(function (r) {
      state.devices = r.devices || [];
      if (!state.devices.some(function (d) { return d.id === state.deviceId; })) {
        var remembered = store('device');
        var hit = state.devices.filter(function (d) { return d.id === remembered; })[0];
        state.deviceId = hit ? hit.id : (state.devices[0] ? state.devices[0].id : null);
      }
      renderDevices();
    }).catch(function () {});
  }

  function renderDevices() {
    var box = $('devices');
    box.innerHTML = '';
    if (!state.devices.length) {
      box.appendChild(el('div', { class: 'empty', text: '正在搜索同一网络下的电视…' }));
    }
    state.devices.forEach(function (d) {
      box.appendChild(radioItem({
        icon: ICONS[d.type] || '📺',
        name: d.name,
        meta: [TYPE_NAMES[d.type] || d.type, d.model, d.host].filter(Boolean).join(' · '),
        checked: d.id === state.deviceId,
        onRemove: d.manual ? function () {
          api('POST', '/api/devices/remove', { id: d.id }).then(loadDevices, function (err) { toast(err.message, true); });
        } : null,
        onSelect: function () {
          state.deviceId = d.id;
          store('device', d.id);
          renderDevices();
          updateCastButton();
        },
      }));
    });
    updateCastButton();
  }

  $('refreshDevices').addEventListener('click', function () {
    api('POST', '/api/devices/refresh').catch(function () {});
    $('devices').innerHTML = '<div class="empty"><span class="spinner"></span> 正在搜索…</div>';
    setTimeout(loadDevices, 2500);
  });

  $('addForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var v = $('addInput').value.trim();
    if (!v) return;
    var body = /^https?:\/\//.test(v) ? { location: v } : { type: 'chromecast', host: v.split(':')[0], port: Number(v.split(':')[1]) || 8009 };
    api('POST', '/api/devices', body).then(function (r) {
      toast('已添加：' + r.device.name);
      state.deviceId = r.device.id;
      $('addInput').value = '';
      loadDevices();
    }).catch(function (err) { toast('添加失败：' + err.message, true); });
  });

  // ---------- candidates ----------
  function kindBadge(c) {
    if (c.audioUrl) return '音视频分离';
    if (c.silent) return '无声音';
    if (c.kind === 'hls') return c.live ? 'HLS 直播' : 'HLS';
    if (c.kind === 'dash') return 'DASH';
    var m = (c.mime || '').split('/')[1] || 'video';
    return m.replace('x-', '').toUpperCase();
  }

  function describe(c) {
    var host = '';
    try {
      var u = new URL(c.url);
      host = u.host + u.pathname.replace(/^.*(\/[^/]{0,40})$/, '…$1');
    } catch (e) { host = c.url; }
    var bits = [];
    if (c.label) bits.push(c.label);
    if (c.variants) bits.push(c.variants + ' 种清晰度');
    if (c.length && c.kind === 'progressive') bits.push((c.length / 1048576).toFixed(1) + ' MB');
    bits.push(host);
    return bits.join(' · ');
  }

  function renderCandidates(message) {
    var box = $('candidates');
    box.innerHTML = '';
    if (message) box.appendChild(el('div', { class: 'empty', text: message }));
    state.candidates.forEach(function (c, i) {
      box.appendChild(radioItem({
        icon: c.drm ? '🔒' : '🎬',
        name: c.title || state.title || '视频 ' + (i + 1),
        meta: c.drm ? ('受 ' + c.drm + ' DRM 保护，无法投屏') : describe(c),
        badge: c.drm ? 'DRM' : kindBadge(c),
        warn: Boolean(c.drm),
        checked: i === state.candidateIndex,
        onSelect: function () {
          state.candidateIndex = i;
          renderCandidates();
          updateCastButton();
        },
      }));
    });
    updateCastButton();
  }

  function runExtract(payload) {
    $('extractBtn').disabled = true;
    $('deeperBtn').hidden = true;
    state.candidates = [];
    state.candidateIndex = -1;
    renderCandidates('');
    $('candidates').innerHTML = '<div class="empty"><span class="spinner"></span> 正在解析视频地址（最长约 1 分钟）…</div>';
    return api('POST', '/api/extract', payload).then(function (r) {
      state.title = r.title || state.title;
      state.candidates = (r.candidates || []);
      state.candidateIndex = state.candidates.findIndex(function (c) { return !c.drm; });
      if (!state.candidates.length) {
        renderCandidates(r.drm
          ? '该网页使用 DRM 版权保护，无法投屏。'
          : '没有找到可播放的视频。请先在网页里点播放，再用书签脚本或扩展投屏。');
      } else {
        renderCandidates();
        // The first find may be the advert; yt-dlp and the headless browser come later.
        state.lastExtract = payload;
        $('deeperBtn').hidden = !state.canDig || Boolean(payload.thorough);
      }
    }).catch(function (err) {
      renderCandidates('解析失败：' + err.message);
    }).then(function () {
      $('extractBtn').disabled = false;
    });
  }

  $('deeperBtn').addEventListener('click', function () {
    runExtract(Object.assign({}, state.lastExtract, { thorough: true }));
  });

  $('extractForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var url = $('urlInput').value.trim();
    if (!url) return;
    // The same page as the bookmarklet sent: use everything it told us again.
    if (state.handoff && state.handoff.page === url) { runHandoff(); return; }
    var host = hostOf(url);
    if (state.contextHost && state.contextHost !== host) {
      // Cookie and Referer were for another site; that one's login is none of this one's business.
      $('cookieInput').value = '';
      $('refererInput').value = '';
    }
    state.contextHost = host;
    state.handoff = null;
    state.title = null;
    $('handoff').hidden = true;
    state.pageUrl = url;
    var headers = {};
    if ($('refererInput').value.trim()) headers.referer = $('refererInput').value.trim();
    runExtract({ url: url, cookie: $('cookieInput').value.trim() || undefined, headers: headers });
  });

  // Typed in after the last use, so meant for the link in the box now.
  ['cookieInput', 'refererInput'].forEach(function (id) {
    $(id).addEventListener('input', function () { state.contextHost = null; });
  });

  function hostOf(url) {
    try { return new URL(url).hostname; } catch (e) { return ''; }
  }

  // ---------- bookmarklet hand-off (#p=<base64url JSON>) ----------
  function decodePayload(b64) {
    var s = b64.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function handleHandoff() {
    var m = /^#p=([\w-]+)/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    var p;
    try { p = decodePayload(m[1]); } catch (e) { toast('无法读取网页传来的数据', true); return; }
    // Any website can open this page with data of its choice. Harmless for public
    // addresses, but it must not make the gateway open the router's admin page.
    var host = hostOf(p.page || (p.cands && p.cands[0] && p.cands[0].url));
    if (isLanHost(host) && !window.confirm('要让网关打开内网地址 ' + host + ' 吗？\n如果不是你自己点的投屏书签，请取消。')) return;
    state.handoff = p;
    runHandoff();
  }

  function isLanHost(host) {
    return host.indexOf('.') < 0 || /^\[/.test(host) || /\.(local|lan|home|internal|localhost|home\.arpa)$/.test(host) ||
      /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host);
  }

  function runHandoff() {
    var p = state.handoff;
    state.pageUrl = p.page;
    state.title = p.title;
    $('handoff').hidden = false;
    $('handoffTitle').textContent = p.title || p.page;
    $('handoffHost').textContent = hostOf(p.page);
    $('urlInput').value = p.page || '';
    if (p.drm) toast('该网页使用了 DRM 加密播放器，可能无法投屏', true);
    runExtract({
      url: p.page,
      title: p.title,
      cookie: p.cookie,
      userAgent: p.ua,
      candidates: p.cands || [],
      frames: p.frames || [],
      drm: p.drm ? 'DRM' : undefined,
    });
  }

  // ---------- cast ----------
  function updateCastButton() {
    var c = state.candidates[state.candidateIndex];
    $('castBtn').disabled = !(state.deviceId && c && !c.drm);
  }

  $('castBtn').addEventListener('click', function () {
    var c = state.candidates[state.candidateIndex];
    if (!c || !state.deviceId) return;
    var btn = $('castBtn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> 正在投屏…';
    var media = {
      url: c.url,
      audioUrl: c.audioUrl,
      audioHeaders: c.audioHeaders,
      hostHeaders: c.hostHeaders,
      noReferer: c.noReferer,
      kind: c.kind,
      mime: c.mime,
      headers: c.headers,
      title: c.title || state.title,
      pageUrl: state.pageUrl,
      live: c.live,
      drm: c.drm || undefined,
    };
    api('POST', '/api/cast', { deviceId: state.deviceId, media: media, mode: $('modeSelect').value })
      .then(function (r) {
        state.session = r.session;
        toast('已交给「' + r.session.deviceName + '」，正在确认是否播放…');
        showNow();
      })
      .catch(function (err) { toast(err.message, true, 10000); })
      .then(function () {
        btn.textContent = '投屏到电视';
        updateCastButton();
      });
  });

  // ---------- now playing ----------
  function fmt(t) {
    if (t == null || !isFinite(t)) return '--:--';
    t = Math.max(0, Math.floor(t));
    var h = Math.floor(t / 3600);
    var m = Math.floor((t % 3600) / 60);
    var s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }

  var STATE_TEXT = { playing: '播放中', paused: '已暂停', stopped: '已停止', loading: '加载中', idle: '空闲', unknown: '状态未知', offline: '电视离线' };

  function modeName(s) {
    if (s.mode === 'transcode' && s.reencode) return '重新编码';
    return { direct: '直连', proxy: '网关代理', transcode: '转封装' }[s.mode] || s.mode;
  }

  // The TV accepting a video does not mean it plays; the gateway keeps watching
  // and switches to another way of delivery if it does not.
  function phaseText(s, st) {
    if (s.phase === 'failed') return '投屏失败：' + (s.problem || '电视没有播放');
    var tried = (s.attempts || []).map(modeName).join('、');
    if (s.phase === 'starting') {
      return (tried ? tried + '没有成功，改用' + modeName(s) + '重试…' : '正在用' + modeName(s) + '投屏，等待电视开始播放…');
    }
    var text = (STATE_TEXT[st.state] || st.state || '') + (st.error ? ' · ' + st.error : '');
    if (st.muted) text += ' · 电视静音中：浏览器要求先按一下遥控器的“确认”键才能出声';
    if (s.phase === 'unverified') text += ' · 无法确认电视是否在播放，请看一眼电视';
    if (tried) text += ' · ' + tried + '不行，已自动改用' + modeName(s);
    return text;
  }

  function showNow() {
    var s = state.session;
    $('now').hidden = false;
    $('nowTitle').textContent = s.title || '网页视频';
    $('nowDevice').textContent = '→ ' + s.deviceName;
    $('nowMode').textContent = modeName(s);
    store('session', s.id);
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(poll, 2000);
    poll();
  }

  function poll() {
    if (!state.session) return;
    api('GET', '/api/sessions/' + state.session.id).then(function (r) {
      var st = r.status || {};
      $('nowMode').textContent = modeName(r);
      $('nowState').textContent = phaseText(r, st);
      $('nowState').className = r.phase === 'failed' ? 'small now-failed' : 'muted small';
      if (r.phase === 'failed' && state.phase !== 'failed') toast(phaseText(r, st), true, 12000);
      state.phase = r.phase;
      $('playPause').textContent = st.state === 'playing' ? '⏸' : '▶';
      if (!state.seeking) {
        var seek = $('seek');
        seek.max = st.duration || 0;
        seek.value = st.position || 0;
        seek.disabled = !st.duration || r.live;
      }
      state.position = st.position;
      $('back10').disabled = $('fwd10').disabled = Boolean(r.live) || st.position == null;
      $('posText').textContent = fmt(st.position);
      $('durText').textContent = r.live ? '直播' : fmt(st.duration);
      if (st.volume != null && document.activeElement !== $('volume')) $('volume').value = st.volume;
    }).catch(function (err) {
      if (err.code === 'NO_SESSION') endNow();
    });
  }

  function endNow() {
    clearInterval(state.pollTimer);
    state.session = null;
    store('session', null);
    $('now').hidden = true;
  }

  function control(action, value) {
    if (!state.session) return Promise.resolve();
    return api('POST', '/api/sessions/' + state.session.id + '/control', { action: action, value: value })
      .then(function (r) {
        if (r.ended) endNow();
        else setTimeout(poll, 400);
      })
      .catch(function (err) { toast(err.message, true); });
  }

  $('playPause').addEventListener('click', function () {
    control($('playPause').textContent === '⏸' ? 'pause' : 'play');
  });
  $('stopBtn').addEventListener('click', function () { control('stop'); });
  $('back10').addEventListener('click', function () { control('seek', Math.max(0, (state.position || 0) - 10)); });
  $('fwd10').addEventListener('click', function () { control('seek', (state.position || 0) + 10); });
  $('seek').addEventListener('input', function () { state.seeking = true; $('posText').textContent = fmt(Number($('seek').value)); });
  $('seek').addEventListener('change', function () {
    control('seek', Number($('seek').value)).then(function () { state.seeking = false; });
  });
  $('volume').addEventListener('change', function () { control('volume', Number($('volume').value)); });

  // Our own last cast, or whatever is running (started from the extension or another phone).
  function resumeSession() {
    var id = store('session');
    api('GET', '/api/sessions').then(function (r) {
      var list = r.sessions || [];
      // Newest first, our own before all others.
      list.reverse().sort(function (a, b) { return (b.id === id) - (a.id === id); });
      return firstLive(list);
    }).then(function (s) {
      if (state.session) return; // cast something in the meantime
      if (!s) { store('session', null); return; }
      state.session = s;
      showNow();
    }).catch(function () {});
  }

  /** The gateway also lists films that somebody ended with the TV's own remote. */
  function firstLive(list) {
    var s = list.shift();
    if (!s) return Promise.resolve(null);
    return api('GET', '/api/sessions/' + s.id).then(function (r) {
      return /^(playing|paused|loading)$/.test(r.status.state) ? r : firstLive(list);
    }, function () { return firstLive(list); });
  }

  // ---------- bookmarklet ----------
  function setupBookmarklet() {
    fetch('/static/bookmarklet.js').then(function (r) { return r.text(); }).then(function (src) {
      var code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/__GATEWAY__/g, location.origin)
        .split('\n').map(function (l) { return l.trim(); }).join('');
      var href = 'javascript:' + encodeURIComponent(code);
      var a = $('bookmarklet');
      a.href = href;
      a.addEventListener('click', function (e) {
        e.preventDefault();
        toast('请把它加入书签（长按/拖到书签栏），在视频网页上点它');
      });
      $('copyBm').addEventListener('click', function () {
        var done = function () { toast('已复制，新建书签并把网址替换成这段代码'); };
        var fallback = function () {
          if (copyText(href)) done(); else showCode(href);
        };
        if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(href).then(done, fallback);
        else fallback();
      });
    });
  }

  /** Last resort: let the user copy by hand. Not window.prompt(), Chrome cuts its text to 2000 characters. */
  function showCode(text) {
    var box = $('bmCode') || el('textarea', { id: 'bmCode', readonly: '', rows: '4', style: 'width:100%;margin-top:8px;font-size:16px' });
    box.value = text;
    $('copyBm').parentNode.appendChild(box);
    box.focus();
    box.setSelectionRange(0, text.length);
    toast('没能自动复制，请长按下面的代码 → 全选 → 复制');
  }

  /** The gateway is a plain http page, where the clipboard API does not exist. */
  function copyText(text) {
    var box = el('textarea', { readonly: '', style: 'position:fixed;top:0;left:0;opacity:0;font-size:16px' });
    box.value = text;
    document.body.appendChild(box);
    box.focus();
    box.setSelectionRange(0, text.length); // select() does nothing on iOS
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* not supported */ }
    box.remove();
    return ok;
  }

  function init() {
    loadInfo();
    loadDevices();
    resumeSession();
  }

  // http://gateway/#token=...&s=<session>: remember them, then clean the address bar.
  (function () {
    var hash = new URLSearchParams(/^#p=/.test(location.hash) ? '' : location.hash.slice(1));
    var given = hash.get('token') || new URLSearchParams(location.search).get('token');
    if (given) store('token', given);
    if (hash.get('s')) store('session', hash.get('s'));
    state.token = given || store('token');
    if (given || hash.get('s')) history.replaceState(null, '', location.pathname + (/^#p=/.test(location.hash) ? location.hash : ''));
  })();
  init();
  setInterval(loadDevices, 10000);
  setupBookmarklet();
  handleHandoff();
  window.addEventListener('hashchange', handleHandoff);
})();
