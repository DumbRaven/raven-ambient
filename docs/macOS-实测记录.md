# macOS 实测记录

这台机器上真跑出来的数，以及跑到这些数之前撞过的墙。

**为什么单独记一份**：`docs/开发文档.md` 第 8 节写的是移植**怎么做**的，那里没有任何一个 Mac 上的实测数字——它自己就写着「没验证过 .app 实际启动、没在真 Mac 跑过像素基线」。这份补的就是那个缺口：哪些验过、数是多少、哪些还没验。

和 `重构交接-2026-11-16.md` 一样，这里只写「代码里看不出来的东西」：环境为什么长这样、某个数为什么是这个量级、哪条路试过了走不通。能从代码读出来的一律不写。

---

## 1. 这台机器的环境事实

macOS **27.2.1**（BuildVersion `26B131`），**arm64**，GPU `Apple M6`（12 核，Metal 4）。

### 没有的东西

| 工具 | 状态 | 后果 |
|---|---|---|
| Xcode / Command Line Tools | 无 | `/usr/bin/git` 和 `/usr/bin/python3` 都是**占位壳**：一跑就弹「要不要安装开发者工具」的窗，然后 `exit 1`。`file` 看它们是正常的 universal binary，只有跑起来才发现是壳 |
| Homebrew | 无 | 所有 brew 装的工具都得另想办法 |
| ffmpeg | 无 | 造测试音频只能用系统自带的 `afconvert` / `say` |

`/usr/bin/git` 是壳这件事影响很大：**这个仓库曾经因此没有 .git**。当时的判断是「tarball 解压时丢了」，实际上是「就算有 .git 也没有 git 能用」被误读成了「没有 .git」。

### 装上的东西

| 工具 | 位置 | 版本 | 怎么来的 |
|---|---|---|---|
| node | `~/.local/node/bin` | **v24.11.0** | 自己装的 |
| npm | 同上 | **11.6.1** | 跟 node 一起 |
| git | `~/.local/git`（150M） | **2.56.1** | 从 npm 包 **dugite**（GitHub Desktop 用的那个 git 分发）里取出来的完整 git |
| media-control | `~/.local/bin/media-control` | **0.9.0** | 从 Homebrew bottle 直接拉的预编译包，**没装 brew** |

**每条命令都要 `export PATH=$HOME/.local/node/bin:$PATH`**，否则找不到 node。

### git 的两个非显然要求

`~/.local/git-env.sh` 里三个变量，缺一个就会出不同的错：

```bash
export PATH="$HOME/.local/git/bin:$PATH"
export GIT_EXEC_PATH="$HOME/.local/git/libexec/git-core"      # 不设：网络操作报 "remote-https is not a git command"
export GIT_TEMPLATE_DIR="$HOME/.local/git/share/git-core/templates"  # 不设：只是模板警告
```

- **本地操作**（status / log / diff / commit）只要 PATH。
- **网络操作**（clone / fetch / push）**必须**额外有 `GIT_EXEC_PATH`——`git-remote-https` 这个 helper 在 `libexec/git-core` 里，git 不会自己找过去。报错信息是 `git: 'remote-https' is not a git command`，看起来像 git 缺功能，实际只是找不到 helper。

### 音频设备

只有两个：

```
27GX           Output Channels: 8   Transport: DisplayPort
Mac mini扬声器  Output Channels: 2   Transport: Built-in      Default Output Device: Yes
```

**没有任何虚拟声卡**（`system_profiler SPAudioDataType | grep -i 'cable\|blackhole'` 零命中）。这一条决定了 lineMode 在这台机器上打不开，见第 5 节。

### 显示器

```
27GX:  Resolution: 5120 x 2880
       UI Looks like: 2560 x 1440 @ 120.00Hz
       Main Display: Yes
```

**120Hz，帧预算 8.33ms，不是 16.67ms。** 拿 60Hz 的直觉读帧间隔数据会得出完全错误的结论。

---

## 2. 三个数

打包产物 `release/mac-arm64/Raven Ambient.app`，对应提交 `a552096`。测量脚本在 `/tmp/qa/`（`cdp.mjs` / `cold.mjs` / `rss.mjs` / `frames.mjs`），**不属于仓库**，是临时工具。

### 2.1 冷启动到可交互：**255.7 ms**（中位，n=5）

**起点**：Node 侧 `spawn()` 返回时的 `process.hrtime.bigint()`。这之后才发生 `posix_spawn`、exec、Electron 初始化。
**终点**：页面内 `performance.now()`，判据是 `.view-tabs button` 的 `getBoundingClientRect()` 宽高都 > 0——用户真正能点的那一刻。

换算方式：页面自己报 `performance.timeOrigin`（wall clock 毫秒），减去 spawn 的 wall 时间得到「页面 0 点相对 spawn 的偏移」，再把页面内的 `performance.now()` 加回去。**所以这些数字里不含 CDP 往返延迟。**

| run | pid | 页面 timeOrigin 相对 spawn | **可交互** | 开屏开始淡出 | 开屏移除 |
|---|---|---|---|---|---|
| 1 | 18415 | 169 ms | **242.5 ms** | 4222.0 ms | 4806.3 ms |
| 2 | 18441 | 181 ms | **254.9 ms** | 4237.2 ms | 4818.4 ms |
| 3 | 18463 | 181 ms | **255.7 ms** | 4246.1 ms | 4828.1 ms |
| 4 | 18484 | 196 ms | **270.3 ms** | 4262.1 ms | 4845.0 ms |
| 5 | 18505 | 189 ms | **262.6 ms** | 4241.9 ms | 4822.5 ms |

中位 **255.7 ms**，极差 27.8 ms。

**必须区分冷缓存与热态。** 同一版产物第一次被系统打开时测到 **1241.7 ms**（`pageOrigin` 本身就 1155 ms，pid 18290），之后连续 5 次稳定在 242–270 ms。前者是新 .app 从未被读过、整包要从磁盘冷加载的代价，只发生一次。把 1241.7 当「Mac 启动要 1.2 秒」是错的。

**为什么「开屏移除」是 4.8 秒却不是启动慢**：`dist/index.html:108` 的 `.splash-clock` 是 `animation: splash-clock 4000ms linear both`，`src/splash.ts:35` 的 `dismissSplash()` 先 `await animationDone()` 等所有 `splash-*` 动画 `finished`，才加 `is-leaving`，再等 `SPLASH_FADE + 60 = 580ms` 才 `remove()`。

所以 4806 ms ≈ 4000（设计动画）+ 580（淡出）+ 约 230（启动）。**应用在 255 ms 就已经渲染完、能点了，只是被开屏盖着。** 用户感觉「启动慢」反馈的是那 4 秒开屏，不是 Electron。

### 2.2 空闲内存：**440.8 MB**（整棵进程树 4 个进程）

主进程 pid **18532**。`ps -o rss=` 的单位是 **KB**。

为什么取整棵树：Electron 的内存在主进程、GPU 进程、Network Service、Renderer 之间分布，只报主进程会漏掉三分之二。

| 时刻 | wall (UTC) | 主进程 | Helper | Helper | Renderer | **合计** |
|---|---|---|---|---|---|---|
| t=5s | 2026-11-27T12:22:37.352Z | 150.4 MB | 93.5 MB | 46.6 MB | 149.4 MB | **440.0 MB** |
| t=15s | 2026-11-27T12:22:47.371Z | 150.9 MB | 93.4 MB | 46.8 MB | 149.5 MB | **440.5 MB** |
| t=30s | 2026-11-27T12:23:02.370Z | 150.8 MB | 93.4 MB | 46.8 MB | 149.8 MB | **440.7 MB** |
| t=45s | 2026-11-27T12:23:17.375Z | 150.0 MB | 93.4 MB | 46.8 MB | 149.7 MB | **439.9 MB** |
| **t=60s** | **2026-11-27T12:23:32.370Z** | 150.7 MB | 93.4 MB | 46.8 MB | 150.0 MB | **440.8 MB = 451392 KB** |
| t=90s | 2026-11-27T12:24:02.365Z | 150.8 MB | 93.4 MB | 46.8 MB | 144.8 MB | **435.8 MB** |

**60 秒取 440.8 MB（451392 KB）**。5 秒即稳态，90 秒内波动 1.1%，没有缓慢增长。

这个数就是 Electron 的固定底噪。它是「原生化能省多少」的上限参考，不是可优化项。

### 2.3 播放期间的帧间隔：28 秒 / 3349 帧，**超过 32ms 的 0 帧**（启动首帧除外）

窗口 680×948、dpr=2、`visibilityState: "visible"`；音频 `/tmp/long35.m4a`（33.8 秒）。

**为什么必须在真实窗口里量**：`docs/重构交接-2026-11-16.md` 记过，离屏窗口（`show: false`）会把 rAF 钉在 16.67ms，看起来完美但用户看到的是另一回事。离屏数据只能同环境相对比较。

**为什么采样在页面里跑而不在 Node 里**：CDP 往返有 5–15ms 抖动，拿来当帧计时器会把网络延迟算成渲染卡顿。

| 次 | 帧数 | 跨度 | mean | p50 | p95 | p99 | max | >16.7ms | **>32ms** | fps |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 3350 | 28008.7 ms | 8.36 | 8.3 | 9.7 | 10.1 | 98.6 ms | 2 | **1** | 119.6 |
| 2 | 3349 | 28003.9 ms | 8.36 | 8.3 | 9.8 | 10.1 | 108.4 ms | 1 | **1** | 119.6 |
| 3 | 3351 | 28008.4 ms | 8.36 | 8.3 | 9.9 | 10.3 | 100.1 ms | 1 | **1** | 119.6 |

唯一超 32ms 的帧，三次都落在**第 3 帧**（开播后 107.3 / 122.2 / 108.4 ms，间隔 98.6 / 108.4 / 100.1 ms）——是采集刚启动、渲染进程首帧合成的代价，**不是播放造成的**。之后 27.9 秒连续播放，超 32ms 的帧为 **0**。

中位 8.3ms 正贴着 120Hz 的 8.33ms 预算，p99 10.1ms 只超预算 1.8ms。

**播放确证**（这个应用用 Web Audio 解码，**页面里没有 `<audio>` 元素**，`document.querySelectorAll('audio').length === 0` 已实测，所以不能看 `audio.currentTime`）：

```
5s  → 进度条 value 141/1000   14.1%（预期 14.8%）
10s → 289/1000   28.9%（预期 29.6%）
15s → 438/1000   43.8%（预期 44.4%）
20s → 579/1000   57.9%（预期 59.1%）
28s → 819/1000   81.9%
```

线性推进，与 33.8 秒时长吻合。

---

## 3. media-control 的真实行为

**0.9.0**，BSD-3-Clause，作者 Jonas van den Berg。

### 它不是二进制，是 Perl 脚本

`~/.local/bin/media-control` 是 10168 字节的文本文件，`#!/usr/bin/perl`，系统自带 perl **5.34.1**（`built for darwin-thread-multi-2level`）。

**这是设计，不是偷懒。** macOS 15.4 起，MediaRemote.framework 对调用方的 bundle id 有要求。Perl 解释器的 bundle id 是 `com.apple.perl`，以它身份调用就能通过。换成普通二进制会被拒。

### 目录结构必须并排，软链必失败

```
~/.local/bin/media-control                     ← 脚本本体
~/.local/lib/media-control/mediaremote-adapter.pl
~/.local/lib/media-control/MediaRemoteAdapterTestClient   (77920 字节)
~/.local/Frameworks/MediaRemoteAdapter.framework          (Mach-O thin arm64, adhoc 签名)
```

适配层用 `$FindBin::Bin/../lib` 和 `$FindBin::Bin/../Frameworks` 拼路径，`FindBin` 解析的是**真实脚本路径**。所以软链到别处会报：

```
Can't open perl script ".../bin/../lib/media-control/mediaremote-adapter.pl"
```

**bin / lib / Frameworks 必须并排放在同一个前缀下。** 我把它们放在 `~/.local` 下，正好对应 `~/.local/bin` 这条候选路径。

### 安装方式：没装 brew 也能拿到

ungive/media-control 和 ungive/mediaremote-adapter 的 GitHub release **都没有二进制 assets**（只有源码，正式分发只走 brew）。实际做法是从 Homebrew bottle 拉预编译包：

```bash
# 1. 拿匿名 token
curl -s "https://ghcr.io/token?scope=repository:homebrew/core/media-control:pull&service=ghcr.io"
# 2. 直接拉 blob（arm64_tahoe 那个）
curl -L -H "Authorization: Bearer $TOKEN" \
  "https://ghcr.io/v2/homebrew/core/media-control/blobs/sha256:93aaf6b1e2e004..."
```

必须选对系统代号。同一版本有 `arm64_tahoe` / `arm64_sequoia` / `arm64_golden_gate` 三个 blob。

### 子命令

`get` / `stream` / `test` / `send` / `seek` / `shuffle` / `repeat` / `speed`

- `get`：单次快照，平铺 JSON
- `get --bundle-id=ID`：强制读指定应用；无匹配时输出 `[]`（不是 `null`）
- `get --now`：额外汇总一个 `elapsedTimeNow` 字段
- `stream --no-diff --debounce=200`：长驻，每行一个 `{type:"data", diff:false, payload:{...}}`
- `test`：自检，退出码 0 = 适配层可用

### `get` 单次快照不可靠，`stream` 可靠

这是实测最反直觉的一条。Music.app 在播 33.8 秒的音频，`get` 连续读 **6 次全是 `null`**（在 2.4 秒内）；同一时刻起 `stream` 就立刻有数据。

项目本身只用 `stream`（`electron/now-playing-mac.cjs` 里 `spawn(tool, ['stream', '--no-diff', '--debounce=200'])`），所以这不成问题。**但要记住：`get` 拿到 null 不能证明「没有在播放」，也不能证明「读不到」。**

另外 `get` 有一条**时间窗陷阱**：早期用 `~/probe-music/t1.m4a` 测，那音频只有 **1.783946 秒**，而 `open` 本身要 0.085 秒、人看到 prompt 再敲命令必然超过 1.78 秒，于是永远是 null。当时误判成「media-control 失效」。换成 33.8 秒的音频后一切正常。

### 能读到的字段（真实 payload，17 个）

```json
{
  "playbackRate": 1,
  "contentItemIdentifier": "194::195",
  "album": "",
  "mediaType": "MRMediaRemoteMediaTypeMusic",
  "playing": true,
  "elapsedTime": 0,
  "timestamp": "2026-11-27T12:31:10Z",
  "bundleIdentifier": "com.apple.Music",
  "processIdentifier": 18913,
  "isMusicApp": true,
  "title": "long35",
  "uniqueIdentifier": -8944328538971309000,
  "duration": 33.81265306122449,
  "artist": "",
  "genre": "",
  "composer": "",
  "supportedCommands": [ /* 39 项，含 Play/Pause/TogglePlayPause/Stop/Seek 等 */ ]
}
```

**`elapsedTime` 恒为 0，`timestamp` 冻结**。Music 只在开始播放时上报一次进度，之后不更新。唯一能拿真实进度的是 `get --now` 的 `elapsedTimeNow`。

这条限制**不影响任何功能**：`src/now-playing.ts` 的 `NowPlaying` 只有 `app / title / artist / album / status / playing / cover` 六个字段，`grep elapsedTime src/` 零命中。项目不显示进度。

### 项目实际只用其中 6 个

`electron/now-playing-mac.cjs` 的 `parseLine()` 映射：

| media-control 字段 | 项目字段 | 说明 |
|---|---|---|
| `bundleIdentifier` | `app` | 原样传 bundle id，显示名映射在 `src/now-playing.ts` 做 |
| `title` | `title` | 非字符串一律当空串 |
| `artist` | `artist` | 同上 |
| `album` | `album` | 同上 |
| `playing` | `status` / `playing` | `title` 非空 + `playing===true` → `Playing`；有标题但没在放 → `Paused`；没标题 → `None` |
| `artworkData` + `artworkMimeType` | `cover` | 拼成 `data:${mime};base64,${artwork}`；MIME 缺省 `image/jpeg` |

**stream 首行的 `payload` 是 `{}`**，解析后得到 `app/title/artist/album` 全空、`status: "None"`。这是正常的启动态。

去重靠 `[app, title, artist, album, status].join('\u0000')` 做签名，相同就跳过——否则页面每 200ms 重算一次碟面配色，白白掉帧。

---

## 4. 逐条验过的链路（`a552096` 修的就是这里）

`TOOL_CANDIDATES` 原本只列 brew 的三个路径：

```js
'/opt/homebrew/bin/media-control',  // Apple Silicon 的 brew
'/usr/local/bin/media-control',     // Intel Mac / 旧 brew
'/opt/local/bin/media-control',     // MacPorts
```

这台机器三条全无（`/usr/local` 归 root 不可写），于是 `toolPath()` 返回 `""` → `start()` 返回 `false` → 应用走 `handle(EMPTY)` → 页面永远显示「没有外部音乐」。

**这个 bug 极难查**：`media-control get` 在命令行里一切正常，应用里什么都不显示，日志里没有任何错误——因为这整条链本来就是**设计成静默降级**的。

修法是追加第四条候选 `path.join(os.homedir(), '.local', 'bin', 'media-control')`，原三条保留。

**关于 `/usr/local/bin` 的一条原则**：即使它此刻可写，也不该把第三方二进制放进去。那是系统目录，塞东西进去是坏习惯，而且换台机器就失效。代码里加 `~/.local/bin` 候选才是对的做法。

验证了三层：

1. **源码**：`toolPath()` → `/Users/dumbraven/.local/bin/media-control`
2. **产物内代码**：把 `app.asar` 里的 `electron/now-playing-mac.cjs` 抽出来（8228 字节），与工作区文件字节一致，含 `.local` 那条
3. **端到端**：产物代码 + 真实 Music.app 播放 → `start()` 返回 `true`，收到 `{"app":"com.apple.Music","title":"long35","status":"Playing","playing":true,"cover":""}`

修复前 `start()` 是 `false`。

---

## 5. 已知未验 / 已知做不到

### 5.1 封面：2026-11-28 用带封面的真实文件验通了（并抓到一个去重 bug）

**之前是未验状态**：`artworkData` / `artworkMimeType` 这两个字段 media-control 的 README 里有，但我们没有一首带封面的歌，payload 里根本没有这两个 key，只验过 `parseLine` 的映射逻辑（单测），没验过 media-control 真的吐不吐。

**现在验通了**，用的是自己造的文件：`ffmpeg -i long35.m4a -i cover.png -map 0:a -map 1:v -c:v mjpeg -disposition:v attached_pic`，塞一张 600×600 的蓝橙条纹图，导入 Apple Music 播放。media-control 的真实输出：

```
title = "Artwork Test"
artist = "Raven QA"
album = "Probe Album"
playing = true
bundleIdentifier = "com.apple.Music"
artworkMimeType = "image/jpeg"
artworkData len = 63032          ← base64，真实存在
```

`parseLine` 转出来：`cover = "data:image/jpeg;base64,/9j/4AAQSkZ…"`，长度 63055；把这串 base64 解回来是 47274 字节、头 4 字节 `ffd8ffe0`（标准 JPEG 头），**打开就是那张条纹图，没有坏**。

app 界面也确认了：`.vinyl-label` 的 `background-image` 是 `url("data:image/jpeg;base64,/9j/4AAQSkZJRg…")`，长度 63062；`.playing-title` 显示 `APPLE MUSIC` / `Artwork Test`。

**顺带修掉一个真 bug（`electron/now-playing-mac.cjs` 的 `consume`）**：去重签名原来只含 `[app, title, artist, album, status]`，**不含封面**。而 macOS 是分两步给数据的——先歌名歌手，几百毫秒后才补封面。于是第二条「带封面」的消息签名与第一条相同，被去重直接跳过，**页面永远拿不到封面**，唱盘中心只剩一块纯色。

症状极隐蔽：**有时有封面、有时没有**，取决于两条消息哪条先到。真机上第一次看到封面（`bgImageLen: 63062`），换个时机再跑就变成 `bgImageLen: 4`（`none`），一开始还以为是异步取色把图盖掉了。

修法：签名里加 `String(payload.cover.length)`——放长度不放整串 base64（封面几万字节到几 MB，塞进签名会让每次比较都搬一大段字符串）。补了 `tests/now-playing-mac.test.ts` 的「先到的是歌名、后到的是封面——第二条不能被去重吃掉」，并做了负向验证：把这一项删掉，测试立刻红。

**紧接着又抓到第二个（同一处代码，`e010496`）**：签名修好之后封面能显示了，但**稳定 8 秒后突然变空**（真机连续采样：前五次都是 `63062`，第八秒变 `0`）。原因是系统会**反复**推同一条消息，其中一部分不带 artwork——「带封面」→「不带封面」两条连着推，第二次把唱盘中心清掉了。

修法：记 `lastCover` / `lastKey`（`app\u0000title`）。同一首歌里后一条没封面就把上一张补回来；只有换歌（key 变了）才允许没有封面。`stop()` 里一并清空，避免下次起来拿上一次会话的封面。补测试「同一首歌，后面那条不带封面也不能把已显示的封面抹掉」，同样做了负向验证。

**修完之后真机连测 20 秒，`bgImageLen` 全程 `63062` 不变**；截图里唱盘中心是那张蓝橙条纹封面，盘体颜色也是从封面取出来的（橙蓝渐变彩胶）。


### 5.2 lineMode：已解耦，没声卡也能显示歌名（`ae28db8` 落地）

**原来的问题**（保留下来当背景，它是这条设计决定的由来）：`cabinet.lineMode` 一个开关同时管了两件事——显示外部播放器歌名（只要元数据），和用虚拟声卡抓声音做环境音避让（要 `MediaStream`）。绑在一起的后果是：抓不到声卡时 `toggleLineMode` 里 `change({ lineMode: true })` 走不到，而 `App` 里 `if (!cabinet.lineMode) { setNowPlaying(emptyNowPlaying); return; }` 把订阅链路的入口整个关掉——连歌名都拿不到，`media-control` 永远不会被拉起。

**现在的语义**：「我要接入外部播放器，有没有声卡都行」。开关打开先试抓声卡：

- 抓到 → 全都开，与以前一致；
- 抓不到 → **仍然打开**。歌名、封面照常显示（它们来自系统媒体会话，与声卡无关），环境音照常起来（它是这个模式里唯一还会出声的东西），设置面板用 `noCableHint` 一次说清缺什么、装好之后怎么让它生效。

**为什么不用另外两种改法**（都考虑过，都否了）：

1. 新增 `extInfo` 字段：只解决「能读到元数据」。而显示层全都挂在 `lineMode` 上（`App` 里的 `externalDisc`、`playingNow`/`discTitle`/`discSubtitle`/`discCover`/`miniDiscSource`/`canSkipDisc`、`stageNow`，以及 `ListeningRoom` 里那处），不一起放宽的话界面上一个字都不会多，属于做了等于没做；还会引入两个 effect 抢同一个 media-control 子进程。
2. 拆成两个开关：设置面板从 1 维变 2 维，而 Mac 上「有元数据没声卡」是常态，每次都让用户面对两个开关去猜该开哪个。

**错误分类也一起改了**：`src/line-in.ts` 新增 `isRetriable()`。`lineError` 只装**可重试**的失败（`NotAllowedError` / `NotReadableError` / `OverconstrainedError`）——那三样配「再试一次」按钮有意义；`NotFoundError`（没装/没插）是**常态不是故障**，放进带按钮的位置等于给一条必然失败的假出路，它改走 `noCableHint` 那条状态说明。

**当时以为的能力边界（后来被推翻，见 5.4）**：`src/line-in.ts` 的 `cablePattern` 只认 VB-Cable，装 BlackHole 也不会被认出来，所以当时判断 Mac 上「外部音乐响起时压低环境音」用不了。**这个结论在 2026-11-28 被实测推翻**——走 Core Audio process tap（`audiotee`）不需要任何虚拟声卡，详见 5.4。

本机实测的三态（2026-11-27）：

| 状态 | 电表行 | 错误块 |
|---|---|---|
| 没装声卡 | `noCableHint`（含「装好之后关掉再打开这个开关」） | 不出现 |
| 系统拒权限 | 「外部音乐没有接通」 | 「系统拒绝了录音权限」+「再试一次」 |
| 关掉开关 | 整块不渲染 | 不出现 |

第一行和错误块**永远不同时出现**，这是 `isRetriable` 那条规则直接推出来的结果。

### 5.3 测试：全绿；那 5 条失败曾经是函数真失守，不是平台差异

**这一节在 2026-11-27 晚改过两次，第二次把结论整个推翻了。**

原先记的是：Mac 上 429 通过 / 5 失败，5 条来自 `tests/media-grants.test.ts`，断言 `looksLikeFolder('C:\\')` 这类 Windows 路径语义，判定为「在 macOS 上本来就不成立，不是回归」，处理方式是「加平台跳过」。

**这个判断是错的。** 那 5 条能失败，是因为 `looksLikeFolder()` 在 macOS 上真的失守了——它对任何路径都返回 `true`。实测（`ae28db8` 之前）：

```
"/"                true   ← 整个磁盘可以授权进来
"/System"          true
"/System/Library"  true
"/private"         true
"/Applications"    true
"/Volumes/Ext"     true
```

三个根因：

1. 黑名单 `['c:\\windows', 'c:\\program files', ...]` 全是 Windows 路径，在 macOS 上传入的 `/System` 一个都匹配不上。
2. 更隐蔽：`blocked.some(prefix => lower.startsWith(prefix + '\\'))` 把分隔符硬编码成反斜杠。即使往黑名单里加 `/System`，也判断不出 `/System/Library`（Mac 用 `/`）。
3. 根目录判据 `/^[a-zA-Z]:$/` 只认盘符。`/` 去掉尾斜杠是**空串**，一路放行。

**`ae28db8` 的修法——不改测试，改函数**：

- 按**路径自身长什么样**选解析器，不按跑在哪台机器上：有盘符或 UNC 前缀走 `path.win32`，以 `/` 开头走 `path.posix`，裸相对路径才用宿主平台。于是 `C:\Windows` 在 Mac 上也拒、`/System` 在 Windows 上也拒，两条契约与宿主无关。
- 黑名单按平台分两份（`WINDOWS_BLOCKED` / `POSIX_BLOCKED`），**逐段比对**而不是前缀字符串拼接。
- 根目录与挂载盘根单独挡（`/`、`/Volumes`、`/Volumes/<盘名>`），盘里的子目录照常放行——用户的素材通常在 `/Volumes/Ext/素材` 下面。

**现在的数字**：2026-11-27 那次是 Mac 与 Windows **都是 434 tests / 434 pass / 0 fail**；2026-11-28 加了 Apple Music 封面与去重两条（见 5.1），Windows 侧现在是 **441 tests / 441 pass / 0 fail**。`tests/media-grants.test.ts` 从 12 条涨到 15 条，新增的 3 条把这次 bug 本身固化成回归（含「在 Mac 上 `C:\Windows` 也必须拒」这条与宿主无关的契约）。

**教训一（比结论有用）**：把测试失败归因成「这个平台不适用」之前，先确认它在那个平台上**该不该**通过。这次差点用 5 条 `skip` 把一个「整盘可授权」的安全洞盖掉。判据是：测的是「什么该被拒绝」，就别问「这个平台上成不成立」，要问「这个平台上对应的是什么」。

**教训二**：`isVolumeRoot()` 第一版写了 `if (process.platform !== 'darwin') return false;`，和上面刚立的原则正相反——Windows 上它直接跳过，`/Volumes/Ext` 就放行了。是新增的测试抓出来的。判「该用哪个默认解析器」时用 `process.platform` 是对的，判「某个具体路径该不该拒」时用它就错。

### 5.4 系统音频：路线验证可行，但 macOS 27 的授权不落盘（2026-11-28 收工时的真实状态）

**这一节在 2026-11-28 晚被整个改写过。** 原来写的是「能实现了，不需要虚拟声卡也不用 native 代码」——技术路线那半是对的，但「装进 app 就能用」那半**没做成**。收工时的事实是：`audiotee` 能从 Terminal 里抓到真实音频，从 app 自己 spawn 起来永远是静音。下面按「已验证 / 已排除 / 卡在哪」分开记，别再把推测当成结论。

#### 已验证可行：Core Audio process tap

`audiotee`（[makeusabrew/audiotee](https://github.com/makeusabrew/audiotee)）——预编译 Swift 二进制，用 macOS 14.2+ 的 Core Audio taps API 把系统输出写成裸 PCM 到 stdout。604760 字节，Mach-O universal（x86_64 + arm64），MIT。

**同一份脚本、同一台机器，只有发起进程不同**的四次实测（都是 `--sample-rate 48000 --chunk-duration 0.2`，16-bit LE 单声道，边 `afplay` 放测试音频边采）：

| 怎么起的 | `launchctl managername` | 结果 |
|---|---|---|
| SSH（`mac_run.ps1`） | `Background` | `nonzero=0 peak=0` |
| `launchctl asuser 501 sudo -u dumbraven`（强换会话） | `Aqua` | `nonzero=0 peak=0` |
| `open xxx.command` → Terminal.app | `Aqua` | **`nonzero=332332 peak=29891`，15.5%** |
| 同上，重启 Mac 后第一次 | `Aqua` | **`nonzero=328817 peak=24004`，69.9%** |

还有两次破锁后的成功：`48.7%` 与 `33.4%`。**这条路线本身是通的，PCM 是真的。**

`audiotee` 的 stderr 有一条完整的成功链可以作为「tap 建成了」的判据：

```
AudioHardwareCreateProcessTap completed {"status":"0"}
Tap format retrieved {"channels":"1","sample_rate":"48000"}
Audio converter created 48000→16000
Using device's native format {bits_per_channel:16, channels:1, ...}
stream_start
Creating IO proc
```

**只有走到 `stream_start` / `Creating IO proc` 才算 IO proc 挂上了**。卡在 `Successfully retrieved device format` 之后就没了，等于 tap 建了但没开始推数据。

#### 已排除的两条路（实测过，不是查文档推的）

1. **Electron 的 `audio: 'loopback'`**：`electron.d.ts:22940` 原文「...is currently only supported on Windows」。macOS 上给这个值，`getDisplayMedia` 要么返回 `readyState` 从 `t=0` 就是 `ended` 的死轨（Background 下实测），要么整个请求挂到超时（Aqua 下实测）。**Chromium 内建 CATap 是 Web 版的能力，Electron 的 `setDisplayMediaRequestHandler` 在 darwin 上不接受这个参数，两件事不能划等号。**
2. **`useSystemPicker: true`**：`AbortError: Timeout starting video source`，连 video 都起不来。

#### 已排除的签名路子：`--options runtime` 走不通

Core Audio tap 会让 `coreaudiod` 向 `tccd` 查 `kTCCServiceMicrophone`，而 hardened runtime 下这条要求 `com.apple.security.device.audio-input` entitlement：

```
Prompting policy for hardened runtime; service: kTCCServiceMicrophone
requires entitlement com.apple.security.device.audio-input but it is missing
```

给 app 加 `--entitlements` 能让这条消失（`AUTHREQ_PROMPTING` 出现），但**加 `--options runtime` 会让 app 启动即崩**：

```
Library not loaded: @rpath/Electron Framework.framework/Electron Framework
Reason: code signature in '.../Electron Framework' not valid for use in process:
        mapping process and mapped file (non-platform) have different Team IDs
```

把每个 Mach-O（Electron Framework 本体、libGLESv2、libffmpeg、各 Helper、Squirrel、Mantle、ReactiveObjC、chrome_crashpad_handler）都用 ad-hoc 重签一遍再签外层，照样报同样的 Team IDs 不一致。**Electron Framework 需要 Apple 官方 Team ID，ad-hoc 签名没有，这条路彻底走不通。**

#### 顺带查清的两件事

**cdhash 是确定的，不会因为「重新打包」而随机变化。** 同一个包、同一条签名命令连签两次，`CDHash` 完全一致（实测 `756ffa630763031b99042f9dae8c0aafd0a8cefc`）。`scripts/package-mac.cjs` 里 `identity: null` 会让 electron-builder 跳过签名、直接用 Electron 自带的 linker-signed 签名，那条 cdhash 也是内容决定的（`2e8fbaade7de12b32c80708466ff71ac0ca2ace4`）。**之前观察到的「每次 cdhash 都变」是我混用了三种签名方式（先 `--deep`、再 `--sign -`、再带 `--entitlements`）造成的人为结果，不是必然。**

**「系统音频录制」的授权不写进 `TCC.db`。** 全盘只有 `/Library/Application Support/com.apple.TCC/TCC.db` 一份，`select distinct service from access` 里从来没有 `kTCCServiceAudioCapture`；`/Library/Preferences/Audio/com.apple.SystemSettings.plist` 里的 `Tap_UIDList` 也始终是空数组。`tccd` 内存里能记出 `authValue=2`（允许），但**不落盘**——重启 `tccd` 或换 responsible 进程就丢。

#### 卡在哪：coreaudiod ↔ tccd 的死锁

app 自己 spawn `audiotee` 时永远静音。用 `sample` 把两边都抓下来，是一条三方互锁：

```
audiotee        mach_msg / HALC_ProxyObject::SetPropertyData      （等 coreaudiod 回包）
coreaudiod      HALS_IOContext::CheckTCCAudioInputAccess
                  → CheckTCCAndThrow
                  → macOS_TCC_And_Input_Status_Handler::CheckTCC
                  → TCCAccessCheckAuditToken                      （等 tccd 回包）
tccd            RunLoop（等用户点弹窗，而弹窗走 UserNotificationCenter）
```

`audiotee` 的 IO 线程栈停在 `caulk::mach::semaphore::wait_signal_or_error` → `semaphore_wait_signal_trap`，几千个采样不动一次；`processAudio` 回调一次都没进。核验命令：

```
sudo sample <audiotee pid> 2 -f /tmp/a.txt   # 看有没有 processAudio / IOWorkLoop
sudo sample <coreaudiod pid> 2 -f /tmp/c.txt # 看有没有 CheckTCCAudioInputAccess
```

**两个实测出来的规律：**

1. **只 `killall coreaudiod` 无效，必须 `killall -9 tccd coreaudiod` 同时杀**。死锁形成以后杀一边，另一边还在等，重新请求立刻再次锁死。同时杀掉后立刻跑，成功率 100%（复现过两次：48.7% 和 33.4%）。
2. **TCC 按 `responsible` 进程查，不是按发起请求的二进制。** `procinfo` 显示 app 内 spawn 的 `audiotee` 的 `responsible pid` 就是 app 主进程；Terminal 里跑时 responsible 是 `com.apple.Terminal`（有授权）。所以「同一个二进制，Terminal 里能出声、app 里全零」不是文件坏、不是路径错——**是授权身份不同**。

**重启 Mac 解决不了这个问题。** 重启后 Terminal 路径第一次就直接 69.9%（不用破锁），说明死锁是长时间运行累积的状态；但 app 自己 spawn 仍然是 SILENT、`Tap_UIDList` 仍然为空。清理掉所有多余的 `.app` 副本（`~/Raven Ambient.app.old*` 等四份）也没有改变结论。

#### 收工时的结论与下一步

**代码保持现状**（`a3798b2` + `e0e6328`）：`audiotee` 子进程管理、PCM→`MediaStream` 拼装、`silent` 判据（2.5 秒没收到非零样本就报 `silent`，不再假装「已接上」）、以及指路「系统设置 → 隐私与安全性 → 录屏与系统录音 → 仅系统录音」的文案，全部保留——它们是对的，只是授权这一步在 macOS 27.2.1 上过不去。

**没做成的是**：让 app 自己在「允许」之后真的拿到 PCM。可能的方向（都未验证）：

1. 等 Apple 修 `TCCAccessCheckAuditToken` 在 audio tap 下的死锁（这是系统 bug 的样子）。
2. 拿 Apple 开发者证书做正式签名 + 公证（`--options runtime` 只有正式签名才不崩），看授权是否变成可持久。
3. 改走 BlackHole 虚拟声卡：`src/line-in.ts` 的 `cablePattern` 改成也认 BlackHole，走已有的 `openCable()` 路径。这条不碰 TCC audio tap，但要用户装驱动 + 建多输出设备。

**不要因为这一节之前的措辞「能实现了」就以为已经能用。** 现在产品层面的真实状态是：Mac 上打开「外部音乐」能显示歌名和封面（`media-control` 那条链与 audio tap 无关，已验），但环境音避让在这台 macOS 27.2.1 上待解。

---

## 6. 踩过的坑

按「撞上时的症状」记，因为这些坑的共同特征是**症状指向错误的方向**。

### `ELECTRON_RUN_AS_NODE=1` 让 Electron 静默假成功

第一次启动 `.app` 时**静默 exit 0、0 秒退出、无任何输出**，连 stderr 都没有。原因是 shell 环境里带着这个变量，它让 Electron 二进制退化成纯 Node，跑完就退。

**以后每条启动命令都要 `env -u ELECTRON_RUN_AS_NODE`。**

### `osascript` 查播放状态会无限卡死

```
timeout 10 osascript -e 'tell application "Music" to get player state'
```

退出码 **124**（超时被杀）。原因是 macOS 自动化授权（TCC）弹窗无人点，进程就一直等。这台机器 `~/Library/Application Support/com.apple.TCC/TCC.db` 都不存在——从没授权过 AppleEvents。

**不要用 osascript 查播放状态。** 要查就用 media-control。

### 拿 `getElementById('splash') === null` 当「加载完成」

页面刚开始加载、DOM 还是空的时候，这个条件**也成立**。等待循环立刻 break，随后查 UI 元素永远是空数组（实测 `所有 input: []`、`所有带 aria-label 的按钮: []`），于是误判成「页面没有那些元素」。

正确判据是等**实际要用的元素**出现：`.view-tabs button` 与音频 file input 同时存在。

### `DOM.querySelector` 的 nodeId 会因 React 重渲染失效

报 `Error: Could not find node with given id (-32000)`。两次 CDP 往返之间节点就可能被替换。

改用 `objectId`：先 `Runtime.evaluate` 拿到 JS 对象句柄，再 `DOM.setFileInputFiles({objectId, files})`。句柄指向具体对象，重渲染不影响。

顺带：`DOM.setFileInputFiles` 是**真的走了 input 的 change 事件**，比在页面里造 `File` 对象更接近用户真实操作。

### 打桩 `fs.existsSync` 返回 true 会造成假绿灯

打桩让它说「工具在」，但 spawn 的路径实际不存在 → spawn 失败 → 触发 `stop()`。看起来测通了，实际什么都没跑。

**只有真路径才可靠。**

### `delete report.stats.deltas.length ? null : null`

这行语法上合法（`delete` 一个三元表达式的结果），但语义是 `delete null`，抛 `TypeError: Cannot delete property 'length' of [object Array]`。整轮测量数据算完了却没写进文件。

### 每跑完一次要等 CDP 端口真正释放

否则下一次会连到上一个实例，测出来的「启动时间」是零。做法是轮询 `/json/list` 直到连不上为止。

### `asar extract-file` 会把文件写到当前工作目录

我跑了一次 `npx asar extract-file ... electron/now-playing-mac.cjs`，结果在**仓库根目录**留下一个 `now-playing-mac.cjs`。虽然已被 `.gitignore`/未跟踪发现并删掉，但这类命令要留意 cwd。

用项目自带的 `@electron/asar` 更可控：

```js
const asar = require('/Users/dumbraven/Vibe-bold/node_modules/@electron/asar');
asar.extractFile(asarPath, 'electron/now-playing-mac.cjs');  // 返回 Buffer，不写盘
```

---

## 7. 怎么复现这些数

```bash
export PATH=$HOME/.local/node/bin:$PATH
source ~/.local/git-env.sh

# 冷启动 5 次
cd /tmp/qa && env -u ELECTRON_RUN_AS_NODE node run-cold.mjs

# 内存 90 秒
env -u ELECTRON_RUN_AS_NODE node rss.mjs

# 帧间隔 28 秒播放（需要音频）
env -u ELECTRON_RUN_AS_NODE node frames.mjs

# 单测
cd ~/Vibe-bold && node --test --test-reporter=tap tests/now-playing-mac.test.ts
```

造 30 秒以上的测试音频（系统自带，不需要 ffmpeg）：

```bash
# 40 个「长文本。」→ 36.9 秒；正常语速下约 0.9 秒/句
LONG=""; for i in $(seq 1 40); do LONG="${LONG}长文本。"; done
say -o /tmp/long.aiff "$LONG" && afconvert -f m4af -d aac /tmp/long.aiff /tmp/long35.m4a
afinfo /tmp/long35.m4a | grep duration   # 确认时长，别想当然
```

**别用短句子凑**：一句「这是一段用于测试的语音」只有 7.7 秒，不够测流畅度（5 次切歌半秒就结束了，测不出东西）。念文本前先在心里估一下字数，造完一定要 `afinfo` 确认。


---

## 八、系统音频的最终方案：BlackHole 虚拟声卡（2026-11-28）

前面 5.4 记的是「Core Audio tap 能建起来、但只有从已授权的终端启动才拿得到数据」。
那一版最终没能用在产品里：`kTCCServiceAudioCapture` 在 macOS 27 上**从不落库**，
`tccutil` 不认识它，`coreaudiod ↔ tccd` 还会死锁。所以换成了虚拟声卡。

### 8.1 两条路都试过，结论是「Mac 上只能用虚拟声卡」

| 路 | 结果 | 为什么不行 |
|---|---|---|
| Electron `audio: 'loopback'` | 拿到 `readyState: 'ended'` 的死轨 | `electron.d.ts` 明写 currently only supported on **Windows** |
| `setDisplayMediaRequestHandler({ useSystemPicker: true })` | `AbortError: Timeout starting video source` | 系统选择器接管后连 video 都起不来 |
| Core Audio tap（`audiotee` 子进程） | 设备建得起来，PCM 全零 | 授权挂「发起进程」身份，且该服务不落 TCC 库；只能从 GUI 终端跑才有数据 |
| **BlackHole 2ch + 普通录音输入** | **拿到真实音频，电平 100%，避让触发** | 走标准麦克风权限，系统行为稳定 |

装法：`curl https://existential.audio/downloads/BlackHole2ch-0.7.1.pkg`（约 100 KB）→
`sudo installer -pkg -target /` → `sudo killall coreaudiod`，之后
`system_profiler SPAudioDataType` 里会多出 `BlackHole 2ch`。不用重启。

### 8.2 只有 macOS 才会踩的三个坑

1. **「麦克风」设置页是只读记录，没有「+」**。macOS 26 起这一页只有在 app 自己请求过、
   系统弹过授权框之后才会出现条目——用户没法像「录屏与系统录音」那样手动把 app 拖进去。
   所以 `LineIn.open()` 在 darwin 分支里**先 `askMicrophone()`**（主进程
   `systemPreferences.askForMediaAccess('microphone')`），拿到 true 才继续。
   不先要这一下，`getUserMedia` 报的是 `NotFoundError: Requested device not found`
   （系统把设备藏了），会被上层当成「这台机器没装声卡」，让用户去重装一个装好的东西。
2. **`enumerateDevices` 会多报一条 `Default - BlackHole 2ch (Virtual)`，`deviceId` 是字面量 `default`**。
   Electron 40 拿这个 id 去 `getUserMedia({deviceId:{exact:'default'}})` 会抛
   `NotFoundError`（实测），于是「看得到设备却打不开」。`findCable()` 必须**先剔掉
   `id === 'default'` 或 label 以 `Default -` 开头的那条**，选带真 id 的。
   另外 `getUserMedia` 用指定 id 被拒时要退回默认设备，别让上层以为没装声卡。
3. **切换输出设备会让已有的流变成 `ended`**。把系统输出切到 BlackHole（或切回去）时，
   我们抓的那条流会断，`lineLive` 变 false、界面显示「音频来源断开了」。
   这不是 bug，是设备重配的正常结果——重新关开一次开关即可。

### 8.3 验证过什么

用 CDP 驱动真实的打包 app（`--remote-debugging-port=9222`），系统输出切到 `BlackHole 2ch`，
用 `afplay` 循环播测试音频，采样设置面板的电表：

```
第一次(未授权麦克风) maxLevel: 0   文本「音频来源断开了」
授权后               maxLevel: 100 文本「收到外部音乐 · 环境音没有退让」
```

（「没有退让」是因为干净 userData 里没有环境音在播，没有东西可压；避让包络本身与
Windows 共用同一份代码，Windows 侧已有覆盖。）

**没能自动完成的一步**：那个「想要访问麦克风」的系统弹框，CUA 点不动
（`UserNotificationCenter` 的弹框窗口报 0x0 尺寸），最后是让用户手动点的「允许」。
换台新机器装这个 app，第一次开外部音乐时用户也会看到这个弹框——这是系统规定，
不是我们代码能绕的。文案已在 App 里预设（`NSMicrophoneUsageDescription`）。

---

## 九、番茄钟小窗浮在全屏之上：真凶是 `fullscreenable: false`

Mac 上「小窗始终在最前、别人全屏也看得见」一开始不成立：全屏 App 独占一个 Space
（type=4），小窗留在原来的普通 Space（type=1），屏幕上根本看不到它。
`win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })` 明明调了。

三组对照（同一台机器，同一份 Electron 40.10.6，只改窗口参数）：

| 窗口参数 | 层级 | 小窗 Space | onscreen |
|---|---|---|---|
| 带 `fullscreenable: false` | floating | `[1]` | 缺 key（不在屏） |
| 带 `fullscreenable: false` | screen-saver | `[1]` | 缺 key |
| **去掉 `fullscreenable: false`** | floating | **`[1, 33, 61]`** | **true** |

结论：**层级不是关键，`NSWindowCollectionBehavior` 的位才是。**
`fullscreenable: false` 会让 Electron 写入 `NSWindowCollectionBehaviorFullScreenNone`，
它把 `setVisibleOnAllWorkspaces` 想要的 `canJoinAllSpaces | fullScreenAuxiliary` 覆盖掉。
去掉这一位之后，同样一行 API 立刻生效。

对照物：DSH 自己的桌宠（`dsh-pet/runtime/electron-helper`）在同一台机器上能跨全屏，
它的窗口选项里**没有** `fullscreenable`，层级用的也是 `floating`。

顺带记两条：系统通知（layer=8）压在小窗（layer=3）之上，所以整屏截图里可能被通知挡住，
验证要看 `Space` 列表和 `onscreen` 这两个读数，不要只看截图；
小窗内容可用按窗口号单独截图（`cua · screenshot` 传 windowId）确认它确实在渲染。

## 十、2026-11-29：解码、打包、以及三项「未验」的真身

### 这台机器上居然没有 node、也没有 brew

今天从 Windows 走 SSH 过来，`zsh` 里 `npm: command not found`。逐层查下来：

- `PATH=/usr/bin:/bin:/usr/sbin:/sbin`（非交互 SSH 的默认值，不带任何用户级路径）；
- `/opt/homebrew`、`/usr/local/bin` 都不存在，`mdfind -name node` 一个可执行都没命中；
- 但 `~/.local/bin` 里躺着 `media-control` 和 `audiotee`——**这两个当年就是手工放进用户目录的**，正好印证了「这台机器没 brew」这个前提。

处理：从 npmmirror 下 `node-v22.14.0-darwin-arm64.tar.gz` 解到 `~/node`（47 MB，走国内镜像秒下），之后所有命令前面加 `export PATH="$HOME/node/bin:$PATH"`。**没有装 brew，也没有装到系统目录**，代价是这个 node 只有当前用户能用、且不会随系统更新升级。

踩到的第一件事：`npm run` 的脚本 shebang 是 `env node`，所以**只把 `~/node/bin/node` 拿来用不够**，必须让 `npm` 自己的子进程也能找到 `node` —— 也就是必须改 `PATH`，不能只写绝对路径调 `npm`。

### 媒体解码：6000×4000 大图 + 手机竖拍视频

用 CDP 连打包后的 `.app`（启动加 `--remote-debugging-port=9222`），把两条测试文件写进 `media-grants.json`、再把它们塞进 localStorage 的 cabinet 里（`mediaDirs` 留空，模拟「单独导入的条目」）：

| 项目 | 文件 | 结果 |
|---|---|---|
| 图片 | 6000×4000 JPEG（582 KB） | `naturalWidth/naturalHeight = 6000/4000` ✅ |
| 视频 | 576×1280 H.264（9 MB，111.1 秒） | 元数据读到了，`play()` 后 700ms 播放到 0.66s ✅ |

竖拍视频是刻意的：`TemplateStage` 里那条「按 aspect 决定铺满还是留白」的分支，横屏素材根本走不到。

### 三项「未验」的真相：它们根本没实现

原来挂在「未验」清单上的三项，今天逐个查了代码，结论是**不是 mac 特有的缺口，而是两个平台都没有**：

- **拖拽文件导入**：`src/` 里 `onDrop` / `dragover` 零命中。导入只有「选择文件 / 选择文件夹」两条对话框路径。
- **长时间播放防睡眠**：`electron/*.cjs` 里 `powerSaveBlocker` 零命中。
- **专注到点的系统通知**：没有 `Notification` 调用。结束提示是 `src/FocusRoom.tsx:210` 的 `ringChime()`——一声铃声，靠主窗口的 WebAudio 放；窗口最小化时听得到，窗口关掉就什么都没有。

顺带测了渲染层的 `Notification.permission`，是 **`denied`**。所以将来真要加到点通知，**不能在渲染层 `new Notification()`**（会被静默吞掉），得在主进程用 Electron 的 `Notification` 模块，并接受 macOS 第一次会弹一次授权框。

### zip 打包

`MAC_ZIP=1 npm run package:mac` 在这台机器上跑通：

```
release/mac-arm64/Raven Ambient.app
release/Raven-Ambient-0.5.0-mac-arm64.zip   101,010,449 B
```

打包日志里那两行值得记下来，免得以后误判成异常：`skipped macOS code signing reason=identity explicitly is set to null`（ad-hoc 签名的正常输出）、`no node modules returned while searching directories`（我们不用 npmRebuild，依赖全在 dist/electron 里，这行是 electron-builder 在空目录里找依赖，属正常噪音）。

## 十一、2026-11-29：防睡眠到底能不能验证，以及怎么验证

`power:hold` 的实现见 `docs/开发文档.md` 5.10。这一节只记**怎么在真机上确认它真的生效**，因为这件事很容易「看起来成功了」。

### 断言长什么样（别记错名字）

`pmset -g assertions` 里，我们的 blocker 显示为：

```
pid 28549(Raven Ambient): [0x0001108b00019e96] 00:00:03 NoIdleSleepAssertion named: "Electron"
```

要点：

- 类型是 **`NoIdleSleepAssertion`**，**不是** `PreventUserIdleSystemSleep`。`prevent-app-suspension` 在 macOS 上落到前者；`PreventUserIdleSystemSleep` 对应的是 `prevent-display-sleep`（那条会连带禁止息屏，我们故意没用）。
- 名字是 `"Electron"`，这是 Electron 框架写死的，我们不控制。所以**不能靠名字里的「Raven Ambient」判断**，要先 `pgrep -f "Raven Ambient.app/Contents/MacOS"` 拿 pid，再按 `pid <PID>(Raven` 过滤。

### 台上还有一条别人的断言

即使什么都不做，通常也能看到一条 `NoIdleSleepAssertion named: "Playing audio"`（Chromium 在音频设备打开时自己持有）。**它是干扰项**：数「一共几条」会得到 1 而不是 0，容易误判成「我们已经生效了」。判据必须是「有没有 name 为 `Electron` 的那条」。

### 可复现的对照（2026-11-29 实测）

同一次运行里连续发四拍，每拍等 2 秒再读：

| 动作 | `Electron` 那条 | 总条数 |
| --- | --- | --- |
| 不动 | 无 | 1（只有 Playing audio） |
| 发 `power:hold true` | **出现** | 2 |
| 发 `power:hold false` | **消失** | 1 |
| 再发 `true` | **又出现** | 2 |

两个方向的增减都成立，且可以反复重复——这比「播放时断言在」强得多，因为它排除了「音频本身让 Chromium 顺带持有」这种解释。

## 十二、2026-11-29：网易云音乐验证，以及「怎么在一台没有 AX 树的 App 上点鼠标」

### 为什么要单开一节

这一节的核心不是网易云本身，而是**远程操作 Mac GUI 的正确姿势**。踩过的坑很具体：

`osascript -e 'tell application "System Events" to click at {x, y}'` 只对**暴露了 AX 树**的元素有效（Dock、系统设置的行、菜单栏）。它会先在该坐标上做 AX 命中，命中就发 `AXPress`——这条路可行；**坐标上没有 AX 元素时它会报错**（实测两种错误码：`-25200`「没有元素」、`-25211`「不允许辅助访问」——后者的措辞会把人误导成权限问题，其实常常只是那一点上没有 AX 元素）。

网易云音乐（`com.netease.163music`）的窗口内容是自绘的：`count of buttons of window 1` = 0、`groups` = 0，整棵树只有窗口本身。所以 `click at` 对它永远失败，而 `keystroke`（键盘）一直可用——这就是「输得进字、点不了鼠标」的由来。

### 解法：用 CGEvent 直接发鼠标事件，绕开 AX

`~/bin/macclick`（源码 `~/mc.c`，`clang -O2 -framework ApplicationServices -o ~/bin/macclick ~/mc.c`）：
依次 post `kCGEventMouseMoved` → `kCGEventLeftMouseDown` → `kCGEventLeftMouseUp` 到 `kCGHIDEventTap`，参数是**屏幕坐标点**，第三个参数可给点击次数。它不查 AX，所以对任何 App 都有效。

前提只有一个：给 SSH 那条链开「设备控制和数据访问」（系统设置 → 隐私与安全性，把 `sshd-keygen-wrapper` 打开）。实测打开后：`keystroke` 可用、`macclick` 可用、`click at` 仍只对 AX 元素可用。

**坐标换算**：`screencapture -x` 出来的是 5120×2880 像素、显示器逻辑分辨率 2560×1440，所以 `点 = 截图像素 / 2`；把截图缩到 1600 宽看时，`点 = 图上坐标 × 1.6`。

### 网易云音乐 3.1.14（arm64）安装要点

- 官方直链在 homebrew cask `neteasemusic.rb` 里：`https://d1.music.126.net/dmusic/NeteaseCloudMusic_Music_official_<ver>_arm64.dmg`；官方 API `https://music.163.com/api/mac/package/download/latest?arch=arm64&productName=music` 直接返回 `downloadUrl`。
- **直链必须带 `-A <Chrome UA> -e "https://music.163.com/"`**，否则 403（不带 Referer 一律拒绝）。
- 挂载点解析别自己拼 `awk`：卷名是 `网易云音乐`（末尾会被 `printf "%s "` 多加一个空格）。用 `mount | grep "^$DEV" | sed -n 's/.* on \(.*\) (.*/\1/p'`。

### 验证结果（Raven Ambient 0.5.0，Mac）

播放器 `media-control get` 报：

```json
{"title":"吃相freestyle","artist":"QING TIAN/MobBarZ","album":"吃相freestyle",
 "playing":true,"bundleIdentifier":"com.netease.163music","duration":180.4}
```

Raven Ambient 的「正在听」页对应显示：

- 副标题是 **`网易云音乐`** —— 说明 `bundleIds` 那道桥（`com.netease.163music` → `cloudmusic` → `appNames`）在真机上成立；
- 主标题 **`吃相freestyle`**；
- **唱盘标签上是网易云给的专辑封面**（`artworkData` + `artworkMimeType` 拼成的 data URL，`parseNowPlaying` 只收 `data:image/` 开头的那条规则没有误伤它）。

### 歌手名为什么不显示

`ListeningRoom` 这一页按设计只渲染「播放器名 + 歌名」；歌手/专辑出现在**舞台信息条**（`src/stage-text.ts` 的 `nowLine` / `nowDetail`：`歌名 · 歌手 · 播放器` 和专辑行）。Windows 上也是这样，不是 Mac 特有的缺口——所以这一条不需要改。

## 十三、2026-11-29：Mac 上的「检查更新」、以及一次按比例因子复测

### 检查更新原来在 Mac 上是残的

`electron/update.cjs` 的 `pickAsset` 里写死的是 `-win-x64.zip`：在 Mac 上永远挑不到资产，`checkForUpdate` 退回 `{ status: 'unknown', reason: 'no-asset' }`——用户看到的是「没能查到」，而实际上新版可能就在那儿。

改法是按平台后缀挑：`process.platform === 'darwin'` 取 `-mac-arm64.zip`，否则取 `-win-x64.zip`。**挑不到就返回 null，不许「随便拿一个 zip 凑数」**——那会让 Mac 用户下到一个打不开的 Windows 包，比说「查不到」更糟。`tests/update-asset.test.ts` 五条断言钉这一点，其中一条就是「Release 里只有 Windows 包时，macOS 必须返回 null」。

发布侧：`.github/workflows/release.yml` 加了 `macos` job，`needs: windows`（等 Windows 那边用 softprops 把 Release 建好、正文写好），之后只做 `gh release upload <tag> release/Raven-Ambient-*-mac-arm64.zip --clobber`。**不要用第二个 softprops**：它复用已有 Release 时会按 `body_path` 覆盖正文，而 mac job 里没有 `RELEASE-NOTES.md`，跑一次就把说明写空了。

### 按比例因子 1 复测（模拟非 Retina 屏）

Mac mini 接的显示器是 Retina（逻辑 2560×1440、物理 5120×2880）。用 `--force-device-scale-factor=1` 强制 DPR=1 重启应用，再取画面：

- 布局与 DPR=2 时**完全一致**：`Cabinet` 标题、页签胶囊、唱片卡、右栏信息的位置与换行都没变；
- 字号、行高、圆角、间距全部正常，没有被裁掉或挤爆；
- 唯一变化是 1px 细线在 DPR=1 下更实（本该如此，不是缺陷）。

结论：`--wscale` / `cqw` 这套按宽度缩放的写法在非 Retina 上成立。

### 还没验的（需要实物，不是代码问题）

- **多显示器**：这台 Mac 只接了一块屏。`electron/main.cjs` 用 `screen.getPrimaryDisplay().workAreaSize` 限 680×980，理论上换屏/接第二块只是取到的 workArea 不同；但要真验证得接一块副屏，或者用户自己拖到另一块屏上看。
- **Intel Mac**：手上是 Apple Silicon（arm64），`-mac-arm64.zip` 只覆盖这一种。Intel 要另打 `-mac-x64.zip`，`pickAsset` 的 `darwin` 分支也得按 `process.arch` 再分一次——等真有 Intel 机器再说，先不写没验过的分支。

## 十四、2026-11-29：可交互的实时画面，以及「谁的权限」

### 实时画面（`.qa/live2/`）

原来看 Mac 上跑成什么样只能靠 2–3 秒一帧的截图（`screencapture` + SSH 拉回来）。现在换成了 **CDP screencast**：

```
Mac:   Raven Ambient --remote-debugging-port=9222   （只监听 127.0.0.1）
隧道:  Windows 127.0.0.1:19222 → Mac 127.0.0.1:9222   （mac_tunnel.ps1）
服务:  node .qa/live2/server.cjs                       （127.0.0.1:8900）
```

页面在 <http://127.0.0.1:8900/>：帧走 SSE（`Page.screencastFrame`，约 12–18fps，jpeg），鼠标点/移与键盘走 `Input.dispatchMouseEvent` / `dispatchKeyEvent`，**所以是能点的**，不是只读画面。中文输入靠底部那个输入框（`Input.insertText`），键盘事件送不进 IME。

两个坑：

- **隧道进程会残留**：`mac_tunnel.ps1` 被杀之后端口仍被旧进程占着，再启动报 `Only one usage of each socket address`。要先 `netstat -ano | grep 19222` 找 PID、`Stop-Process -Id <pid> -Force`，再重建。
- **CDP 的 ws 地址里带的是 Mac 自己的端口**（`ws://127.0.0.1:9222/...`），经隧道用时必须把 host:port 换成 `127.0.0.1:19222`，否则连的是 Windows 本机的 9222。

### 「系统拒绝了录音权限」真正的原因：SSH 启动

在 SSH 里 `nohup <app>/Contents/MacOS/Raven Ambient &` 启动的实例，设置面板会一直显示「外部音乐没有接通 / 系统拒绝了录音权限」，而系统设置的「麦克风」里那条开关其实是**开着**的。

原因是 TCC 的归因：**权限记在「责任进程」上**。SSH 启动时责任进程是 `sshd-keygen-wrapper`，不是 app 自己，所以 app 拿不到麦克风，`askForMediaAccess` 直接返回 false（连弹窗都不出，因为不是它自己请求的）。

改成 LaunchServices 启动就对了：

```bash
open -a "$HOME/Vibe-bold/release/mac-arm64/Raven Ambient.app" --args --remote-debugging-port=9222
```

同一条命令下设置面板立刻变成「已接上音频来源，等待声音」。**结论：凡是涉及麦克风/屏幕录制的验证，必须用 `open -a` 启动，不能用 SSH 直启**——否则测出来的是假失败，而且会让人误以为是签名或 TCC 数据库的问题。

### 顺带确认

- 用户正常双击打开时，第一次会由系统弹「Raven Ambient 想要访问麦克风」，允许一次即可；重打包（ad-hoc 重签）之后可能需要重新允许一次——这是没有 Developer ID 的代价，已写进已知限制。
- 同一份代码同步到 Mac（`git bundle`）后 `pickAsset` 在真机上返回 `-mac-arm64.zip`，与 `tests/update-asset.test.ts` 一致。

## 十五、2026-12-04：不装虚拟声卡抓系统音频（ScreenCaptureKit）

用户的原话是「这个能不能集成在软件里解压即用」，问的是 BlackHole。答案是不能：
`BlackHole.driver` 是 HAL 插件，必须放进 `/Library/Audio/Plug-Ins/HAL/` 再重启 `coreaudiod`，
需要管理员权限，而且它是 GPLv3。所以改走系统自带的 ScreenCaptureKit。

### 探针先量清楚四件事（`~/sck-probe/`，用 `screencapturekit-audio-capture@1.3.6`）

| 场景 | 10~12 秒内收到的帧 | 中位电平 | 峰 |
| --- | --- | --- | --- |
| 什么都没放 | **0 帧** | — | — |
| `afplay -v 2.0` 放一段环境音 | 489 帧 | −39.2 dB | −25.0 dB |
| 按 App 抓网易云（正在放歌） | 503 帧 | **−34.8 dB** | **−19.2 dB** |
| 停播之后 | **4 帧** | — | — |
| App 最小化、完全隐藏 | 302 帧 | −30.4 dB | — |

- **静音时零帧**，所以「安静」可以用「1.5 秒没收到块」判，不需要看采样值。
- **系统音量 80 与 15，抓到的中位电平是 −31.1 / −31.3 dB**：抓的是 App 的音轨而不是扬声器输出。用户把音量拧到很小，避让照样会触发——这比 BlackHole 那条路（必须把输出切到虚拟设备）在体验上是本质区别。
- **隐藏窗口照样能抓**，所以「最小化到 Dock 继续听」不会让避让失效。

### 权限：两个启动方式，两个结论

- `open -a …` 启动（= 用户双击）：`line:state {ok:false, reason:'denied'}`，`detail` 是 `Screen Recording permission is not granted or no applications are available.`，而且**屏幕上没有弹窗**。
- SSH 里 `nohup …/Contents/MacOS/Raven Ambient --remote-debugging-port=9222` 启动：**能抓到**，6 秒 57 帧、max 0.186（当时网易云正在放《晴天》）。
  原因还是责任进程那一条（见第十四节）：SSH 启动时责任进程是 `sshd-keygen-wrapper`，它早先为了允许 `screencapture` 已经拿到了屏幕录制授权。
- 打开 `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture` 看到的面板名是 **「录屏与系统录音」**，分两节：
  上面「屏幕与系统录音」列 `DSH Computer Use`(开)、`Electron`(开)、**`Raven Ambient`(关)**、`sshd-keygen-wrapper`(开)；
  下面「仅系统录音」有两条 `Raven Ambient`(都开)。
  **也就是说程序已经在列表里，缺的只是上面那条开关——打开它即可，不需要手动「+」添加。**

### 打包：原生模块不进 asar

`npm run package:mac` 之后要能看到 `Contents/Resources/sck/node_modules/` 下三个包
（`screencapturekit-audio-capture`、`node-gyp-build`、`ws`）。实测三处坑：

1. electron-builder **不会**把 optionalDependencies 收进 asar，日志只有一句 `no node modules returned while searching directories`。
2. `files` 里写 `node_modules/...` 对它不生效。
3. `scripts/package-mac.cjs` 自己构造 build 对象时会覆盖 `package.json` 里的 `build.mac.extraResources`——两个地方都得声明。

少放任何一个包时症状都是「静默退回虚拟声卡」，不会报错，所以只能靠 `ls` 这个目录来确认。

### 一个只有打包后才暴露的 bug

`AudioCapture.verifyPermissions()` 是**同步**函数，早先的代码对它 `.catch(…)`，于是抛出
`mod.AudioCapture.verifyPermissions(...).catch is not a function`；而错误文本里含 "permission"，
被 `looksLikePermission` 的正则命中，**把打包问题伪装成「用户拒绝授权」**。改完才拿到真实的 denied/detail。

### 打开开关之后（2026-12-04 17:52 复测）

用户把「屏幕与系统录音」里 Raven Ambient 那条打开之后，改用 `open -a` 启动（就是双击那条路）复测：
`line:watch` 直接 `{ok:true}`，网易云放着《晴天》时 6 秒收到 **57 帧、max 0.0907**；
设置面板「外部音乐」那组显示 **「收到外部音乐 · 环境音正在退让」**——也就是 SCK 的电平真的进了避让包络，
不再是 BlackHole 那条路。**结论：这条路在真实双击启动下可用，前提只是那一个开关。**
