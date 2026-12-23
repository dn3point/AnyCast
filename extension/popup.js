/* Popup / cast panel. Also opened as a full tab from the in-page button. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var settings = null;
  var tabId = null;
  var page = null;
  var items = [];
  var picked = -1;
  var devices = [];
  var deviceId = null;
  var session = null;

  function msg(text, isError) {
    var el = $('msg');
    el.textContent = text;
    el.className = 'msg' + (isError ? ' err' : '');
    el.hidden = !text;
  }

  function radio(opts) {
    var div = document.createElement('div');
    div.className = 'item';
    div.setAttribute('role', 'radio');
    div.setAttribute('tabindex', '0');
    div.setAttribute('aria-checked', opts.checked ? 'true' : 'false');
    var main = document.createElement('div');
    main.className = 'main';
    var n = document.createElement('div');
    n.className = 'name';
    n.textContent = opts.name;
    var m = document.createElement('div');
    m.className = 'meta';
    m.textContent = opts.meta || '';
    main.appendChild(n);
    main.appendChild(m);
    div.appendChild(main);
    if (opts.badge) {
      var b = document.createElement('span');
      b.className = 'badge';
      b.textContent = opts.badge;
      div.appendChild(b);
    }
    div.addEventListener('click', opts.onSelect);
    div.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); opts.onSelect(); }
    });
    return div;
  }

  function shortUrl(u) {
    try {
      var x = new URL(u);
      var file = x.pathname.split('/').pop() || x.pathname;
      return x.host + ' · ' + (file.length > 36 ? file.slice(0, 33) + '…' : file);
    } catch (e) { return u; }
  }

  var KIND = { hls: 'HLS', dash: 'DASH', progressive: '视频文件' };

  function badgeFor(it) {
    if (it.drm) return 'DRM';
    if (it.audioUrl) return '音视频分离';
    if (it.silent) return '无声音';
    return (KIND[it.kind] || it.kind) + (it.live ? ' 直播' : '');
  }

  function renderMedia() {
    var box = $('media');
    box.innerHTML = '';
    if (!items.length) {
      var e = document.createElement('div');
      e.className = 'empty';
      e.textContent = '还没抓到视频。请先在网页里点播放，再打开本面板。';
      box.appendChild(e);
    }
    items.forEach(function (it, i) {
      var meta = shortUrl(it.url);
      if (it.size && it.kind === 'progressive') meta += ' · ' + (it.size / 1048576).toFixed(1) + ' MB';
      if (it.variants) meta += ' · ' + it.variants + ' 种清晰度';
      box.appendChild(radio({
        name: it.earlier ? '之前播放的视频' : (page && page.title) || '视频 ' + (i + 1),
        meta: meta,
        badge: badgeFor(it),
        checked: i === picked,
        onSelect: function () { picked = i; renderMedia(); updateCast(); },
      }));
    });
    $('deep').hidden = !(page && page.page);
    updateCast();
  }

  function renderDevices() {
    var box = $('devices');
    box.innerHTML = '';
    if (!devices.length) {
      var e = document.createElement('div');
      e.className = 'empty';
      e.textContent = settings.gateway ? '没有发现电视（确认在同一 Wi-Fi）' : '';
      box.appendChild(e);
    }
    devices.forEach(function (d) {
      box.appendChild(radio({
        name: d.name,
        meta: [{ dlna: 'DLNA', chromecast: 'Chromecast', web: '电视浏览器' }[d.type], d.model, d.host].filter(Boolean).join(' · '),
        checked: d.id === deviceId,
        onSelect: function () {
          deviceId = d.id;
          ext.storage.local.set({ lastDevice: d.id });
          renderDevices();
          updateCast();
        },
      }));
    });
    updateCast();
  }

  function updateCast() {
    $('cast').disabled = !(deviceId && items[picked] && !items[picked].drm);
  }

  function loadDevices() {
    return gatewayFetch(settings, 'GET', '/api/devices').then(function (r) {
      devices = r.devices || [];
      return ext.storage.local.get({ lastDevice: null }).then(function (s) {
        if (!devices.some(function (d) { return d.id === deviceId; })) {
          deviceId = devices.some(function (d) { return d.id === s.lastDevice; }) ? s.lastDevice : (devices[0] && devices[0].id);
        }
        renderDevices();
      });
    }).catch(function (e) { msg(e.message, true); renderDevices(); });
  }

  function cookieHeaderFor(url) {
    if (!ext.cookies) return Promise.resolve('');
    return ext.cookies.getAll({ url: url }).then(function (list) {
      return list.map(function (c) { return c.name + '=' + c.value; }).join('; ');
    }).catch(function () { return ''; });
  }

  /** Everything the gateway needs to ask for this URL the way the page did. */
  function withContext(it) {
    var headers = Object.assign({}, it.headers || {});
    // Captured headers are exact: some sites send no Referer on purpose.
    var noReferer = it.noReferer || Boolean(it.headers && !it.headers.referer);
    if (!headers.referer && !noReferer) headers.referer = it.frameUrl || undefined;
    if (!headers['user-agent']) headers['user-agent'] = navigator.userAgent;
    // HttpOnly login cookies are invisible to page scripts but available here.
    return (headers.cookie ? Promise.resolve(headers.cookie) : cookieHeaderFor(it.url)).then(function (cookie) {
      if (cookie) headers.cookie = cookie;
      return Object.assign({}, it, { headers: headers, noReferer: noReferer });
    });
  }

  function fromGateway(c) {
    return {
      url: c.url, audioUrl: c.audioUrl, audioHeaders: c.audioHeaders, kind: c.kind, mime: c.mime, headers: c.headers,
      noReferer: c.noReferer, how: c.how || 'gateway', size: c.length, drm: c.drm, live: c.live, silent: c.silent, variants: c.variants,
    };
  }

  /**
   * The list from the browser is raw: dead links, single tracks, encrypted
   * streams. The gateway looks at each one, drops what cannot be played and
   * joins separate picture and sound.
   */
  function verify() {
    if (!settings.gateway || !items.length) return Promise.resolve();
    var before = items;
    return Promise.all(items.slice(0, 16).map(withContext)).then(function (list) {
      return gatewayFetch(settings, 'POST', '/api/extract', {
        url: page && page.page,
        verifyOnly: true,
        candidates: list.map(function (i) { return { url: i.url, headers: i.headers, noReferer: i.noReferer, how: i.how }; }),
      });
    }).then(function (r) {
      // Nothing confirmed (one-time links, say): keep the raw list, casting may still work.
      if (!r.candidates.length || items !== before) return;
      var earlier = {};
      before.forEach(function (i) { if (i.earlier) earlier[i.url] = true; });
      items = r.candidates.map(function (c) { return Object.assign(fromGateway(c), { earlier: earlier[c.url] }); });
      items.sort(function (a, b) { return Boolean(a.earlier) - Boolean(b.earlier); }); // what is on screen first
      picked = items.findIndex(function (i) { return !i.drm; });
      renderMedia();
    }).catch(function () { /* the device list reports connection problems */ });
  }

  function modeName(s) {
    if (s.mode === 'transcode' && s.reencode) return '重新编码';
    return { direct: '直连', proxy: '网关代理', transcode: '转封装' }[s.mode] || s.mode;
  }

  function showSession(s) {
    session = s;
    $('now').hidden = false;
    $('nowText').textContent = (s.title || '网页视频') + ' → ' + s.deviceName;
    $('openGateway').href = settings.gateway.replace(/\/+$/, '') + '/#s=' + s.id +
      (settings.token ? '&token=' + encodeURIComponent(settings.token) : '');
  }

  /** The panel closes with every tap beside it; the film goes on and needs its controls back. */
  function resume() {
    return gatewayFetch(settings, 'GET', '/api/sessions').then(function (r) {
      return firstLive((r.sessions || []).reverse());
    }).then(function (s) {
      if (s && !session) showSession(s);
    }).catch(function () {});
  }

  /** The gateway also lists films that somebody ended with the TV's own remote. */
  function firstLive(list) {
    var s = list.shift();
    if (!s) return Promise.resolve(null);
    return gatewayFetch(settings, 'GET', '/api/sessions/' + s.id).then(function (r) {
      return /^(playing|paused|loading)$/.test(r.status.state) ? r : firstLive(list);
    }, function () { return firstLive(list); });
  }

  /** "Accepted" is not "playing": follow the gateway until it knows. */
  function follow(id) {
    if (!session || session.id !== id) return;
    gatewayFetch(settings, 'GET', '/api/sessions/' + id).then(function (r) {
      if (!session || session.id !== id) return;
      session = r;
      var tried = (r.attempts || []).map(modeName).join('、');
      if (r.phase === 'starting') {
        msg(tried ? tried + '没有成功，改用' + modeName(r) + '重试…' : '已交给「' + r.deviceName + '」，正在确认是否播放…');
        setTimeout(function () { follow(id); }, 1000);
      } else if (r.phase === 'failed') {
        msg('投屏失败：' + (r.problem || '电视没有播放'), true);
      } else {
        msg((r.phase === 'playing' ? '正在「' + r.deviceName + '」播放' : '已投到「' + r.deviceName + '」，请看一眼电视是否在播放') + '（' + modeName(r) + '）');
      }
    }).catch(function (e) { msg(e.message, true); });
  }

  function cast() {
    var it = items[picked];
    if (!it) return;
    $('cast').disabled = true;
    msg('正在投屏…');
    withContext(it).then(function (full) {
      return gatewayFetch(settings, 'POST', '/api/cast', {
        deviceId: deviceId,
        mode: $('mode').value,
        media: {
          url: full.url,
          audioUrl: full.audioUrl,
          audioHeaders: full.audioHeaders,
          kind: full.kind,
          mime: full.mime || undefined,
          headers: full.headers,
          hostHeaders: page && page.hosts,
          noReferer: full.noReferer,
          title: page && page.title,
          pageUrl: page && page.page,
        },
      });
    }).then(function (r) {
      showSession(r.session);
      follow(session.id);
    }).catch(function (e) {
      msg(e.message, true);
    }).then(updateCast);
  }

  function deepExtract() {
    if (!page || !page.page) return;
    $('deep').disabled = true;
    msg('网关正在解析网页（最长约 1 分钟）…');
    // Together with what the browser saw, and not stopping at the first find: the
    // user presses this because the film is not in the list yet.
    Promise.all([cookieHeaderFor(page.page), Promise.all(items.slice(0, 16).map(withContext))]).then(function (r) {
      return gatewayFetch(settings, 'POST', '/api/extract', {
        url: page.page,
        cookie: r[0] || undefined,
        userAgent: navigator.userAgent,
        thorough: true,
        candidates: r[1].map(function (i) { return { url: i.url, headers: i.headers, noReferer: i.noReferer, how: i.how }; }),
      });
    }).then(function (r) {
      if (!r.candidates.length) {
        msg(r.drm ? '该网页使用 DRM 版权保护，无法投屏' : '网关也没有找到视频', true);
        return;
      }
      items = r.candidates.map(fromGateway);
      picked = items.findIndex(function (i) { return !i.drm; });
      msg('网关找到 ' + items.length + ' 个视频');
      renderMedia();
    }).catch(function (e) { msg(e.message, true); }).then(function () { $('deep').disabled = false; });
  }

  function control(action) {
    if (!session) return;
    gatewayFetch(settings, 'POST', '/api/sessions/' + session.id + '/control', { action: action })
      .then(function (r) { if (r.ended) { $('now').hidden = true; session = null; msg('已停止'); } })
      .catch(function (e) { msg(e.message, true); });
  }

  function currentTabId() {
    var q = new URLSearchParams(location.search).get('tab');
    if (q) return Promise.resolve(Number(q));
    return ext.tabs.query({ active: true, currentWindow: true }).then(function (t) { return t[0] && t[0].id; });
  }

  function init() {
    getSettings().then(function (s) {
      settings = s;
      $('setup').hidden = Boolean(s.gateway);
      return currentTabId();
    }).then(function (id) {
      tabId = id;
      return ext.runtime.sendMessage({ type: 'anycast:getTab', tabId: tabId });
    }).then(function (data) {
      page = data || {};
      items = (data && data.items) || [];
      picked = items.length ? 0 : -1;
      $('page').textContent = page.title || page.page || '';
      if (page.drm) {
        $('drm').hidden = false;
        $('drm').textContent = '这个网页正在用 ' + page.drm + ' DRM 播放加密视频，这类视频第三方无法投屏，请使用官方 App。页面上未加密的视频仍可以投。';
      }
      renderMedia();
      if (settings.gateway) { loadDevices(); verify(); resume(); }
    }).catch(function (e) { msg(e.message, true); });
  }

  $('setupForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var v = $('gatewayInput').value.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(v)) v = 'http://' + v;
    var test = Object.assign({}, settings, { gateway: v });
    gatewayFetch(test, 'GET', '/api/info').then(function () {
      return ext.storage.local.set({ gateway: v });
    }).then(function () {
      msg('已连接网关');
      init();
    }).catch(function (err) { msg(err.message, true); });
  });
  $('openOptions').addEventListener('click', function (e) {
    e.preventDefault();
    ext.runtime.openOptionsPage();
  });
  $('cast').addEventListener('click', cast);
  $('deep').addEventListener('click', deepExtract);
  Array.prototype.forEach.call(document.querySelectorAll('[data-act]'), function (b) {
    b.addEventListener('click', function () { control(b.getAttribute('data-act')); });
  });
  init();
})();
