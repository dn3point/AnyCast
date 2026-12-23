# AnyCast 安装教程

照着做完，你就能把手机上大多数网站的视频投到家里的电视。Netflix、Disney+ 和不少平台的会员影视有版权加密，投不了。不需要会编程，只需要复制几条命令。

**三样东西**

| 角色 | 是什么 | 要做什么 |
|------|--------|---------|
| 网关 | 家里一台开着的电脑、NAS 或树莓派 | 安装并运行 AnyCast（第 1–2 步） |
| 电视 | 智能电视、电视盒子、Chromecast | 多数不用装任何东西（第 4 步） |
| 手机 | iPhone 或安卓 | 加一个书签（第 5 步） |

三样必须连**同一个路由器**，不要连“访客网络”。看视频时网关要开着，关机或睡眠就投不了。

> 目前只在 Linux 上用模拟电视和电脑上的 Chrome 测试过。真实电视和手机还没有试过，Windows、macOS、NAS 和树莓派的安装步骤也没有在真机上走过。菜单名称大多来自官方文档，少数来自用户反馈，不同型号和版本可能不一样。

目录：[1 安装](#1-安装网关) · [2 启动](#2-启动网关) · [3 先不用电视测试](#3-第一次测试先不用电视) · [4 连接电视](#4-连接电视) · [5 手机一键投屏](#5-在手机上一键投屏) · [6 长期使用](#6-长期使用) · [7 排错](#7-排错)

---

## 1. 安装网关

按你的设备选一节。需要 Node.js 20 或更高版本；ffmpeg 不是必需，但**强烈建议装**，没有它，音视频分离的网站和老电视会投不了。

### Windows 10 / 11

1. 右键“开始”按钮，打开“终端”（或 PowerShell），依次执行。弹出“是否允许更改”时选“是”，问是否同意条款时输入 `Y`：

   ```bash
   winget install --id OpenJS.NodeJS.LTS -e --source winget
   ```

   ```bash
   winget install --id Gyan.FFmpeg -e --source winget
   ```

   提示找不到 `winget` 时，先在 Microsoft Store 安装“应用安装程序”（App Installer）；或者直接从 [nodejs.org](https://nodejs.org/zh-cn/download) 下载 Node.js 安装包。

2. 下载 [AnyCast 压缩包](https://github.com/dn3point/AnyCast/archive/refs/heads/main.zip)，解压到一个固定的位置，例如“文档”。
3. **关掉刚才的终端窗口**（旧窗口认不出新装的程序）。
4. 打开解压出来的文件夹，一直点到能看见 `package.json` 的那一层。在窗口顶部的地址栏里输入 `cmd` 并回车，会在这个文件夹里打开一个黑色窗口。后面的命令都在这里执行。

### macOS

1. 从 [nodejs.org](https://nodejs.org/zh-cn/download) 下载 macOS 安装包（.pkg）并安装。
2. 安装 ffmpeg，需要用到 [Homebrew](https://brew.sh/zh-cn/)。没装过 Homebrew 的，先在“终端”里执行：

   ```bash
   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
   ```

   装完后，把它在 “Next steps” 下面打印的几行命令复制执行一遍，否则会提示找不到 `brew`。然后执行：

   ```bash
   brew install ffmpeg
   ```

   老的 Intel Mac 可能装不上，可以先跳过。

3. 下载 [AnyCast 压缩包](https://github.com/dn3point/AnyCast/archive/refs/heads/main.zip) 并解压。
4. 打开系统自带的“终端”，输入 `cd` 和一个空格，把解压出来的文件夹拖进窗口，回车。

请用系统自带的“终端”。从 VS Code 等其他程序里启动时，要先在“系统设置 → 隐私与安全性 → 本地网络”里允许那个程序，否则找不到电视。

### Debian / Ubuntu / 树莓派

```bash
sudo apt update && sudo apt install -y git curl ffmpeg nodejs
```

```bash
node -v
```

显示 `v20` 或更高就可以。Debian 13、Ubuntu 26.04 和新版树莓派系统通常满足；Debian 12 和 Ubuntu 24.04 自带的是 v18，需要再装新版（只支持 64 位系统）：

```bash
curl -fsSL https://deb.nodesource.com/setup_26.x -o nodesource_setup.sh
```

```bash
sudo -E bash nodesource_setup.sh && sudo apt install -y nodejs
```

然后下载 AnyCast：

```bash
git clone https://github.com/dn3point/AnyCast.git
```

```bash
cd AnyCast
```

### NAS（Docker）

1. 在 NAS 上安装 Container Manager（群晖）或 Container Station（威联通）。
2. 用 NAS 的网页文件管理，把 [AnyCast 压缩包](https://github.com/dn3point/AnyCast/archive/refs/heads/main.zip) 传到一个共享文件夹并解压。
3. 在 NAS 的控制面板里开启 SSH（群晖在“终端机和 SNMP”里），然后在电脑的终端里登录，换成你的用户名和 NAS 的 IP。输入密码时屏幕上不会显示：

   ```bash
   ssh 用户名@192.168.1.10
   ```

4. 进入解压出来的文件夹，执行 `ls` 能看到 `package.json` 就对了。群晖上的路径类似这样：

   ```bash
   cd /volume1/共享文件夹名/AnyCast-main
   ```

5. 启动（群晖要在前面加 `sudo`，下面其他 `docker` 命令也一样）：

```bash
docker run -d --name anycast --init --network host --restart unless-stopped -v "$PWD":/app -w /app node:26-alpine sh -c "command -v ffmpeg >/dev/null || apk add --no-cache ffmpeg; exec node gateway/bin/anycast.js"
```

```bash
docker logs -f anycast
```

- `--network host` 不能省，否则找不到电视。
- 容器反复重启，或提示没有适合的架构（matching manifest）时：先执行 `docker rm -f anycast`，再把命令里的 `node:26-alpine` 换成 `node:22-alpine` 重新执行。
- NAS 自己开了防火墙的，要允许家里的网段访问。
- Windows / Mac 上的 Docker Desktop 不适用，请直接安装 Node.js。
- 这条命令会开机自动运行，可以跳过第 2 步的启动命令和第 6 步的开机自启。

### 可选：yt-dlp

它能解析上千个网站，粘贴链接投屏时更容易成功。装完后要关掉终端窗口重新打开。Windows：

```bash
winget install --id yt-dlp.yt-dlp -e --source winget
```

macOS：

```bash
brew install yt-dlp
```

Linux（需要 Python 3.11 或更高）：

```bash
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
```

---

## 2. 启动网关

在 AnyCast 文件夹里执行：

```bash
node gateway/bin/anycast.js
```

看到类似下面的内容就成功了：

```
  AnyCast 网关已启动
  手机打开:      http://192.168.1.10:8090
  电视浏览器接收端: http://192.168.1.10:8090/tv
  可选组件:      ffmpeg ✓  yt-dlp ✗  headless ✗
```

- **记下“手机打开”那个地址**，后面一直要用。下文用 `http://192.168.1.10:8090` 举例，请换成你自己的。
- 打印了好几个地址时，选和手机同一网段的那个，通常以 `192.168.` 开头。其他的多半属于虚拟机或 VPN。
- `ffmpeg` 后面是 ✗，说明没装好，或者这个窗口是安装之前打开的。装好后**关掉窗口，重新打开一个**，再启动网关。`yt-dlp` 和 `headless` 是 ✗ 没关系。
- 这个窗口不要关，关掉就停止了。想停止时按 `Ctrl + C`。

### 允许防火墙

**Windows**：第一次启动会弹出防火墙窗口，勾选**专用网络**并允许。然后确认当前网络是“专用”：设置 → 网络和 Internet → WLAN（用网线的选“以太网”）→ 当前网络的属性 → 网络配置文件类型 → **专用网络**。

不小心点了“取消”：打开“Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙 → 更改设置”，找到 `Node.js JavaScript Runtime`，勾选它和“专用”；列表里没有就点“允许其他应用”，选择 `C:\Program Files\nodejs\node.exe`。

**macOS**：询问是否允许 `node` 接受传入连接时，点“允许”。

**Linux**：`sudo ufw status` 显示 `active` 时，放行家里的网段（换成你的）。只开 8090 端口不够，电视的应答会被挡住：

```bash
sudo ufw allow from 192.168.1.0/24
```

---

## 3. 第一次测试（先不用电视）

先把电脑浏览器当成电视，确认网关和手机都正常。这样以后出问题，就知道是不是电视的原因。

1. 在电脑浏览器打开 `http://192.168.1.10:8090/tv`，左下角出现“已连接网关，等待投屏”。在页面上点一下，这样之后能直接出声。网关装在 NAS 上也一样，用任意一台电脑打开即可。
2. 在手机浏览器打开 `http://192.168.1.10:8090`。`http://` 要一起输入。
3. 在“1 选择电视”里选“电视浏览器”。
4. 在“2 选择视频”里粘贴下面任一测试视频，点“解析”，再点“投屏到电视”。

   MP4：

   ```
   https://raw.githubusercontent.com/mediaelement/mediaelement-files/master/big_buck_bunny.mp4
   ```

   HLS（多数视频网站用的格式）：

   ```
   https://storage.googleapis.com/shaka-demo-assets/angel-one-hls/hls.m3u8
   ```

   你的网络打不开这两个网站时，换成任意一个能看的视频网页链接。

电脑上开始播放，手机上出现进度条和暂停按钮，就说明网关和手机都没问题。

<img src="img/phone-home.png" width="280" alt="手机页面：选择电视、选择视频、投屏到电视"> <img src="img/phone-casting.png" width="280" alt="投屏成功后的手机页面，显示正在播放和遥控按钮">

**手机打不开这个页面？** 按顺序检查：

1. 手机连的是家里的 Wi-Fi，不是移动数据或访客网络，并关掉手机上的 VPN / 代理。
2. 地址以 `http://` 开头，结尾有 `:8090`。浏览器提示“不安全”是正常的，这是家里的局域网地址。
3. **安卓 17**：手机设置 → 应用 → Chrome → 权限 → **附近的设备** → 允许，然后彻底关闭 Chrome 再打开。
4. 在网关那台电脑上打开 `http://localhost:8090`（网关在 NAS 上的，用电脑打开网关地址）。能打开，说明网关正常，多半是防火墙拦住了，回到上一节检查。
5. 防火墙也没问题，就在路由器里关闭“AP 隔离 / 无线隔离”，并确认手机和网关连的是同一个路由器，不是一个连光猫、一个连路由器。

---

## 4. 连接电视

打开电视，在手机页面“1 选择电视”右侧点“刷新”。电视出现在列表里就选中它，用第 3 步的测试视频投一次。电视弹出连接请求时选“允许”或“始终信任”。

### 列表里没有电视

先在电视设置里找这些开关（名称因型号而异，也可以在设置里搜“投屏”或“DLNA”）：

| 电视 | 位置 |
|------|------|
| 华为智慧屏 | 设置 → 网络与联接 → 投屏，打开开关 |
| 索尼 | 设置 → 网络和互联网 → 家庭网络设置 → **Renderer**（菜单里就是英文），同一页的访问许可设为自动允许。较新的型号可能没有这一项，会显示为 Chromecast |
| LG | 没有找到专门的开关；较新的型号可能显示为 Chromecast |
| 三星 | 设置 → 通用 → 外部设备管理器 → 设备连接管理器（较新的型号在“连接”下面）；以前点过“拒绝”的，在设备列表里改成“允许” |
| 飞利浦（安卓系统） | 设置 → 无线和网络 → 有线或 Wi-Fi → 数字媒体渲染器 DMR → 开 |
| 小米 / 红米 | 一般不用设置；找不到时打开电视上的“无线投屏”应用，查看投屏设置 |
| 创维、海信、TCL | 没有找到官方说明，在设置里找“DLNA”“多屏互动”“投屏” |
| Chromecast、Google TV | 不用设置，会显示为 Chromecast |

“Miracast”“无线显示”是镜像手机屏幕，和这里用的不是一回事。

### 还是没有：用电视浏览器

这种方法不需要电视支持 DLNA。太老的电视浏览器可能打不开。

用遥控器打开电视上的浏览器，输入 `http://192.168.1.10:8090/tv`，电视就会出现在手机列表里。

- 三星：主页里的 Internet；LG：主页里的“网络浏览器”。
- Google TV / 安卓电视：在应用商店安装 TV Bro。国产电视先在应用商店搜“浏览器”。
- 应用商店里没有浏览器时，用 U 盘安装 TV Bro：在电脑上从 [TV Bro 的发布页](https://github.com/truefedex/tv-bro/releases) 下载 APK，复制到 FAT32 格式的 U 盘，插到电视上，用电视的文件管理打开，允许“未知来源”后安装。新版需要安卓 10 以上，有的品牌不允许自己安装应用。
- 没有声音时，按遥控器的“确认”键。

### 手动添加

电视的 IP 在电视的网络设置里能看到，也可以在路由器的设备列表里查。在手机页面点“找不到电视？”，在“手动添加”里填：

- **Chromecast**：直接填它的 IP，例如 `192.168.1.30`。
- **DLNA 电视**：必须填完整的描述地址，只填 IP 不行。可以在电脑浏览器里试这些地址，出现一页 XML 文字的就是对的：三星 `http://电视IP:9197/dmr`，索尼 `http://电视IP:52323/dmr.xml`，飞利浦 `http://电视IP:49153/nmrDescription.xml`。它们来自网友记录，不保证每个型号都对；其他品牌没有找到固定地址，请用上面的电视浏览器。

手动添加的电视在网关重启后要重新添加。

---

## 5. 在手机上一键投屏

粘贴链接适合偶尔用。平时更方便的是：在视频网页上点一下，自动抓到视频地址。

| 你的手机 | 推荐方法 |
|---------|---------|
| iPhone（Safari） | [书签](#iphonesafari) |
| 安卓 Chrome | [书签](#安卓-chrome)（Edge 可以照着试，菜单名称不同） |
| 安卓，愿意用 Firefox | [浏览器扩展](#浏览器扩展抓取能力最强)，能抓到的视频最多，但要自己签名，步骤较多 |

### iPhone：Safari

**设置（只做一次）**

1. 在 Safari 打开 `http://192.168.1.10:8090`，滑到最下面的“在任意网页一键投屏”，点**复制代码**。
2. 把当前页面加为书签：点“更多”（…）→ 将书签添加至 → 个人收藏 → 存储。找不到“更多”就点搜索栏旁边的“页面菜单”；屏幕上有书本图标的，长按它 → 添加书签。iOS 18 是点“共享”按钮 → 添加书签。
3. 打开书签列表（点“更多”→ 书签，或点书本图标），**长按**刚加的书签 → 编辑。
4. 名称改成 `投屏`。把下面的网址**全部删掉**，再长按 → 粘贴，然后存储。粘贴后的内容要以 `javascript:` 开头。

**使用**：打开视频网页，**先点播放**，再像刚才那样打开书签列表，点“投屏”。页面底部出现“找到 N 个视频地址”，点“打开 AnyCast 投屏”，选电视，投屏。

### 安卓 Chrome

**设置（只做一次）**

1. 在 Chrome 打开 `http://192.168.1.10:8090`，滑到最下面，点**复制代码**。
2. 点右上角 ⋮ → ☆（为此页添加书签）。
3. ⋮ → 书签 → 移动设备书签 → 刚加的书签右侧的 ⋮ → 修改。
4. 名称改成 `投屏`，把网址**全部删掉**再粘贴，点左上角返回（会自动保存）。重新打开“修改”看一下，网址要以 `javascript:` 开头。

不要把代码粘贴到地址栏，Chrome 会删掉开头的 `javascript:`。

**使用**：打开视频网页，**先点播放**。点地址栏，清空后输入完整的 `投屏` 两个字，在下拉列表里**点那个书签**。不要按键盘上的回车，那样会变成搜索。从书签列表里点它，在目前的 Chrome 里没有反应。

### 浏览器扩展（抓取能力最强）

扩展能拿到书签拿不到的登录信息，适合需要登录或防盗链严格的网站。

**电脑 Chrome / Edge**（最容易，也适合先试效果）

1. Chrome 打开 `chrome://extensions`，Edge 打开 `edge://extensions`，开启“开发者模式”。
2. 点“加载未打包的扩展程序”（Edge 是“加载解压缩的扩展”），选择 AnyCast 里的 **`extension` 文件夹**，不是外层文件夹。
3. 点浏览器右上角的拼图图标 → “AnyCast 网页视频投屏”，在弹出的小窗口右上角点“设置”。填网关地址 `http://192.168.1.10:8090`，点“保存并测试”。
4. 刷新视频网页，点播放，右下角出现“📺 投屏 (n)”按钮。点它，选视频和电视，再点“投屏到电视”。

**安卓 Firefox**

正式版 Firefox 只能安装经过 Mozilla 签名的扩展。目前没有现成的签名文件，需要自己签一次：

1. 注册 [addons.mozilla.org](https://addons.mozilla.org) 账号，在[密钥页面](https://addons.mozilla.org/developers/addon/api/key/)生成一对密钥。
2. 在装了 Node.js、有 AnyCast 文件夹的电脑上执行，换成你的两个密钥。提示找不到 `npx` 时，先执行 `sudo apt install -y npm`（Linux），或把 `npx` 换成 `npx.cmd`（Windows PowerShell）。第一次会问是否安装 web-ext，输入 `y`。之后要等 Mozilla 审核，最长约 15 分钟，不要关窗口。成功后，签名好的 `.xpi` 在 `web-ext-artifacts` 文件夹里：

   ```bash
   npx web-ext sign -s extension --channel=unlisted --api-key=你的issuer --api-secret=你的secret
   ```

3. 把 `.xpi` 传到手机。Firefox → 设置 → 关于 Firefox，连点徽标 5 次；返回设置 → 高级 → **从文件安装扩展**，选择它。
4. 在 Firefox 菜单的扩展里点 AnyCast，再点“设置”，填网关地址，点“保存并测试”。安卓 17 连不上网关时，到 Firefox → 设置 → 高级 → 本地网络访问，改成允许。
5. 打开视频网页，点播放，再点右下角的“📺 投屏 (n)”。

提示扩展 ID 已被占用时，把 `extension/manifest.json` 里的 `anycast@anycast.local` 改成类似 `anycast-zhang@anycast.local` 的名字再签。必须保留 `@`，只能用英文字母、数字、点和横线。

**iPhone Safari 扩展**需要 Mac 和 Xcode，而且用免费 Apple 账号安装的 7 天后就失效，一般用书签就够了。步骤见[扩展说明](../extension/README.md)。

---

## 6. 长期使用

### 固定网关的 IP

路由器可能会给网关换 IP，换了以后手机书签和扩展设置都会失效。在路由器管理页面里找“静态 IP 绑定”“DHCP 静态分配”或“地址保留”，把网关设备和它现在的 IP 绑定。用手动添加的电视也绑定一下。

先决定网关用网线还是 Wi-Fi 再绑定，换了要重新绑定。另外关掉随机地址，否则绑定会失效：Windows 在“设置 → 网络和 Internet → WLAN”里关闭“随机硬件地址”；Mac 在 Wi-Fi 的“详细信息”里，私有地址不要选“轮替”。

IP 变了的话，要重新“复制代码”并更新书签。

### 不让电脑睡眠

- **Windows**：设置 → 系统 → 电源，把接通电源时的睡眠改为“从不”。笔记本要插电，并保持开盖。
- **macOS**：用下面的命令启动。笔记本要插电，并保持开盖：

  ```bash
  caffeinate -i node gateway/bin/anycast.js
  ```

### 开机自动运行

先到正在运行网关的窗口按 `Ctrl + C` 停掉它，否则端口会冲突。NAS 上的 Docker 已经会自动运行，不用设置。

**Windows**：在 AnyCast 文件夹里打开黑色窗口（方法见第 1 步），执行下面这条命令，它会在“启动”文件夹里生成 `anycast.cmd`：

```
(echo @cd /d "%cd%"& echo @node gateway\bin\anycast.js) > "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\anycast.cmd"
```

按 `Win + R`，输入 `shell:startup` 回车，双击里面的 `anycast.cmd` 试一次，看到“AnyCast 网关已启动”就成功了。它在你**登录 Windows 之后**运行，所以电脑重启后要登录一次。

**macOS**：在“终端”里进入 AnyCast 文件夹（方法见第 1 步），执行下面这条命令，它会生成 `anycast.command`：

```bash
printf 'cd "%s"\ncaffeinate -i node gateway/bin/anycast.js\n' "$PWD" > anycast.command && chmod +x anycast.command
```

双击它试一次，看到“AnyCast 网关已启动”后，到“系统设置 → 通用 → 登录项”里添加它。

**Linux / 树莓派**：先执行 `which node` 查看 node 的位置，再执行：

```bash
sudo nano /etc/systemd/system/anycast.service
```

粘贴下面的内容，把 `pi` 和路径换成你的。按 `Ctrl + O`、回车保存，再按 `Ctrl + X` 退出：

```ini
[Unit]
Description=AnyCast gateway
Wants=network-online.target
After=network-online.target

[Service]
User=pi
WorkingDirectory=/home/pi/AnyCast
ExecStart=/usr/bin/node gateway/bin/anycast.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now anycast
```

```bash
journalctl -u anycast -f
```

### 和别人共用网络时，设置口令

宿舍、合租、公司网络里，请加一个口令，否则同一网络的人都能用你的网关：

```bash
node gateway/bin/anycast.js --token home2468
```

把 `home2468` 换成你自己的口令，**只能用英文字母和数字**。已经设置了开机自启的，还要按下一节把它写进自启里。

手机第一次打开页面时会问口令，输入一次就会记住，书签不用改。扩展在设置页填“访问令牌”。电视浏览器要输入一个 8 位配对码，它显示在网关窗口和手机页面的“找不到电视？”里。

不要在路由器上把 8090 端口开放到公网。

### 给自启的网关加参数

口令和第 7 步提到的其他参数（例如 `--advertise`、`--no-reencode`），要加在你实际使用的启动命令里，跟在 `anycast.js` 后面：

- **Windows / macOS**：编辑 `anycast.cmd` 或 `anycast.command` 的第二行，然后关掉网关窗口，重新双击它。
- **Linux**：编辑 `anycast.service` 的 `ExecStart=` 那一行，然后执行：

  ```bash
  sudo systemctl daemon-reload && sudo systemctl restart anycast
  ```

- **NAS（Docker）**：删掉旧容器，再重新执行第 1 步的 `docker run` 命令，参数加在 `anycast.js` 后面、引号里面：

  ```bash
  docker rm -f anycast
  ```

### 更新

用 `git clone` 安装的，在 AnyCast 文件夹里执行 `git pull`；用压缩包安装的，重新下载并覆盖原文件夹。然后重启网关：

- 手动启动的：按 `Ctrl + C`，再启动一次。
- Linux 自启的：`sudo systemctl restart anycast`。
- NAS（Docker）：`docker restart anycast`。

电脑上的扩展要在扩展页面点一次刷新图标。

---

## 7. 排错

| 现象 | 怎么办 |
|------|--------|
| 提示 `node` 不是命令 / 找不到 | 关掉终端重新打开；还不行就重装 Node.js |
| PowerShell 提示“禁止运行脚本” | 不要用 `npm start`，用 `node gateway/bin/anycast.js` |
| 提示“端口 8090 已被占用” | 已经有一个 AnyCast 在运行，关掉它；或在命令后加 `--port 8099`，手机地址也改成 8099 |
| 手机打不开页面 | 见[第 3 步](#3-第一次测试先不用电视)末尾 |
| 手机页面正常，但找不到任何电视 | ① 电视开着、连同一个路由器 ② 防火墙放行的是程序或整个家庭网段，不能只放行 8090 端口 ③ 路由器关闭“AP 隔离 / 无线隔离” ④ 光猫和路由器各有一个 Wi-Fi 时，都连路由器的 ⑤ 网关上的 Clash 等先关掉 TUN 模式 ⑥ 改用电视浏览器 |
| 找得到电视，但投屏失败 | 在“投屏方式”里依次试“代理”“转封装”；确认启动时 `ffmpeg` 是 ✓ |
| 电视一直加载，网关有多个 IP | 启动时指定正确的 IP：`node gateway/bin/anycast.js --advertise 192.168.1.10` |
| “还没找到视频地址” | 先点播放，等几秒；还不行就点“打开 AnyCast 投屏”，网关会自动再找一遍（可能要一分钟）。仍然没有时，给网关装 [yt-dlp](#可选yt-dlp) 并重启，或改用浏览器扩展 |
| 投出来的是广告 | 等广告播完再点“投屏”，或在列表里选另一个视频；装了 yt-dlp 的，还可以点“都不是？让网关深入查找” |
| 需要登录的网站投不了 | 用浏览器扩展 |
| 手机能看，投屏却被网站拒绝 | 关掉手机的 VPN，刷新视频网页再投。iPhone 还要关闭 iCloud 专用代理：设置 → 无线局域网 → 当前网络右侧的 ⓘ → 关闭“限制 IP 地址跟踪” |
| 画面卡顿 | 网关尽量用网线；关掉其他占网速的下载；网关性能弱时加 `--no-reencode` |
| 点书签没有反应 | 重新“修改”书签，确认网址以 `javascript:` 开头，而且旧网址已删干净 |

**一定投不了的**：受 DRM 版权保护的视频（Netflix、Disney+，以及不少平台的会员影视内容），请用它们官方 App 的投屏功能。

还是不行时，先停掉正在运行的网关，用下面的命令启动，再投一次，把窗口里的内容发出来排查。里面有你看的视频地址，有的地址带登录信息，发之前请检查：

```bash
node gateway/bin/anycast.js --log debug
```

所有启动参数见 `node gateway/bin/anycast.js --help`，工作原理见[设计文档](DESIGN.md)。
