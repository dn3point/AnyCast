# AnyCast · 网页视频投屏

在手机上打开**任何网站**的视频，一键投到同一 Wi-Fi 下的智能电视。

浏览器自带的投屏只是把视频地址交给电视，而电视的播放器不带 Cookie、不带 Referer、不处理跨域，所以大量网站的视频投不上去。AnyCast 在手机浏览器里抓到**真实视频地址和当时的请求上下文**，再由局域网里的网关替电视拉流、改写播放列表、必要时转封装，并确认电视真的播了出来，不行就自动换一种方式。详细分析见 [docs/DESIGN.md](docs/DESIGN.md)。

> 目前只在模拟电视和真实 Chromium / ffmpeg 上测试过，还没有在真实电视和手机上验证。

| 能解决 | 怎么解决 |
|--------|---------|
| 网页用 MSE/hls.js 播放，浏览器不出现投屏按钮 | 扩展 hook 播放器请求 / 书签脚本读取已请求资源，拿到 m3u8/mpd |
| 防盗链（Referer、Cookie、token 头）→ 电视 403 | 网关中继，回放浏览器的请求头，并改写播放列表里的每个地址；登录 Cookie 只发给它所属的网站 |
| Chromecast 跨域失败 | 中继统一加 `Access-Control-Allow-Origin: *` |
| DASH、音视频分离、FLV、VP9 等，电视不支持 | ffmpeg 实时转封装；编码也不支持时才重新编码为 H.264 |
| 电视接受了指令却没有画面 | 自动依次尝试 直连 → 代理 → 转封装 → 重新编码，都不行会说明原因 |
| 看到一半断线 | 从断点续传，电视察觉不到 |
| TS 切片伪装成 PNG | 中继自动剥离假图片头 |
| 电视没有 DLNA | 电视浏览器打开 `http://网关:8090/tv` 作为接收端 |
| **DRM 版权保护视频** | **不支持**，会明确提示使用官方 App 投屏 |

支持的协议：DLNA/UPnP（大多数智能电视自带，有的需要在设置里打开）、Chromecast / Google TV，以及任何带浏览器的电视。

**第一次安装请看 [详细安装教程](docs/SETUP.md)**：Windows / Mac / 树莓派 / NAS、各品牌电视、iPhone 和安卓，每一步都有说明，附排错表。

## 快速开始

### 1. 运行网关

在家里任意一台常开的设备上（电脑、NAS、树莓派、软路由），需要 Node.js ≥ 20：

```bash
git clone https://github.com/dn3point/AnyCast.git
```

```bash
cd AnyCast
```

```bash
npm start
```

启动后会打印访问地址，例如 `http://192.168.1.10:8090`。网关没有任何 npm 依赖。可选增强：

- `ffmpeg`（含 `ffprobe`）：转封装和重新编码，**强烈建议安装**，否则音视频分离的网站和老电视投不了
- `yt-dlp`：上千个网站的专用解析器
- `playwright`：无头浏览器深度解析（`npm i playwright`）

常用参数（`npm start -- --help` 查看全部）：

| 参数 | 用途 |
|------|------|
| `--port 8090` | 监听端口 |
| `--token <口令>` | 宿舍、公司等共享网络请开启；电视浏览器用配对码连接 |
| `--advertise <ip[:端口]>` | Docker 或多网卡时，指定电视访问网关用的地址 |
| `--allow-host <域名>` | 用域名（反向代理）访问网关时放行 |
| `--no-reencode` | 网关性能弱时禁止重新编码 |

### 2. 在手机上投屏（三选一）

1. **浏览器扩展**（推荐，Firefox 安卓 / Safari iOS / 电脑浏览器）：安装 [`extension/`](extension/README.md)，在设置里填网关地址。看视频时网页右下角出现“📺 投屏”按钮。
2. **书签脚本**（不能装扩展时用，如安卓 Chrome）：手机打开网关地址，按页面底部说明把“投屏”加入书签。看视频时点它；安卓 Chrome 要在地址栏输入“投屏”再点。
3. **粘贴链接**：手机打开网关地址，粘贴网页链接，网关解析后投屏。找到的是广告时，点“让网关深入查找”。

投屏后可以在手机上暂停、拖动进度、调音量、停止。

### 没有电视也能试

```bash
npm run fake-tv
```

会在局域网里模拟一台 DLNA 电视（像真电视一样不带 Cookie/Referer 拉流），投屏结果打印在终端。

## 开发

```bash
npm test
```

```bash
npm run test:browser
```

- `npm test`：119 个单元 + 端到端用例（模拟防盗链网站、模拟 DLNA 电视、模拟 Chromecast、真实 ffmpeg、安全用例）。
- `npm run test:browser`：14 个用例，需要 Playwright + Chromium，测试真实加载的扩展、书签脚本完整流程、电视接收页播放。

```
gateway/
  bin/anycast.js          命令行入口
  src/server.js           HTTP 服务：/api、/r（中继）、/t（转封装）、/tv
  src/cast.js             投屏决策、播放确认与自动降级、会话
  src/proxy/              中继、HLS/DASH 改写
  src/renderers/          DLNA、Chromecast、电视浏览器接收端
  src/discovery/          SSDP、mDNS
  src/extract/            视频地址解析流水线（HTML / yt-dlp / 无头浏览器）
  src/util/               HTTP 客户端、Cookie、内网访问守卫
  public/                 手机遥控页、电视接收端、书签脚本
  tools/fake-dlna-tv.js   模拟电视
extension/                浏览器扩展（MV3）
docs/SETUP.md             安装教程
docs/DESIGN.md            设计文档
```

## 许可

MIT。内置的 hls.js（Apache-2.0）和 dash.js（BSD-3-Clause）见 [gateway/public/vendor](gateway/public/vendor/README.md)。
