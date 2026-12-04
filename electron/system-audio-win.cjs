/**
 * Windows 上「外部播放器」音频的抓取（WASAPI process loopback）。
 *
 * 这是 mac 那条 ScreenCaptureKit 路的 Windows 对应物，职责也一样：**只推电平**，
 * 不把外部音乐拉进我们自己的音频图。理由见 src/system-audio-bridge.ts 顶部的注释。
 *
 * 为什么需要它：在此之前 Windows 只能靠 VB-Cable 虚拟声卡——用户得装驱动、把系统
 * 输出切到虚拟设备，还要拼一个多输出设备才能自己听见。process loopback 是系统自带
 * 的能力（Windows 10 2004+），按进程树抓一份副本，不动系统输出设备，也不需要驱动。
 *
 * 实现上有一层壳：系统 API（`ActivateAudioInterfaceAsync` + `AUDIOCLIENT_ACTIVATION_PARAMS`）
 * 是 C++ COM 接口，Node 碰不到。这里用 application-loopback 包预编译好的
 * `ApplicationLoopback.exe`（MIT，见 electron/vendor/winloop/LICENSE）当子进程，
 * 它把抓到的 PCM 从 stdout 吐出来，我们在这边算 RMS。
 *
 * ⚠ 那个 exe 的调用约定有两个坑，都是实测出来的（README 没写，写错了只会得到 0 字节）：
 *   1. **pid 必须走 argv**，不能像有些示例那样从 stdin 读。
 *   2. **stdin 必须保持打开**。它抓够了会 `getchar()` 等一次输入再退出；stdin 一关
 *      它就报 `Error reading input from getchar.` 然后立刻退，一个字节都不给。
 * 所以 spawn 时给 `stdio: ['pipe','pipe','pipe']` 且**不要** end stdin。
 */

const { spawn, execFile } = require('node:child_process');
const path = require('node:path');

/** 一帧电平最多多久推一次。和 mac 那边保持一致，免得两边手感和门限口径不同。 */
const EMIT_MS = 90;
/** 多久没收到数据就认定「播放器没在放声音」，推 0 让避让退回来。 */
const SILENCE_MS = 1500;
/** 静音时按这个间隔重复推 0——上层靠「最近一次电平」算包络，不推就一直停在旧值。 */
const SILENCE_TICK_MS = 250;
/** 找不到目标进程时多久重试一次（用户可能刚打开播放器）。 */
const RETRY_MS = 3000;
/** 每多久看一眼目标进程还在不在（播放器重启后 pid 会变，名字不变）。 */
const RECHECK_MS = 3000;

/**
 * PCM 格式。用 440Hz / 48kHz / 16-bit 正弦实测确认（`.qa/alb/tone.wav`）：
 * 抓 8 秒得 1519616 字节、int16 峰值 16001（正好等于喂进去的 16000）、
 * 每秒过零 889 次（440Hz × 2 声道 = 880）。按 float32 解释得 2.9e38，明显是垃圾。
 * 所以是 **48000Hz / 2 声道 / int16 小端**，无文件头，纯裸 PCM。
 */
const RATE = 48000;
const CHANNELS = 2;
const INT16_FULL = 32768;

/**
 * 二进制的位置。
 *
 * **不能在 asar 里**：可执行文件塞进 asar 之后没法 spawn。所以 package.json 的
 * `asarUnpack` 里列了它，打包后实际在 `app.asar.unpacked/electron/vendor/winloop/`。
 * 用字符串替换而不是 `app.isPackaged`：开发态也存在「用 asar 跑」的调试场景，
 * 按路径形态判断两种情况都能过（和 electron/audio-tap.cjs 同一套写法）。
 */
function binaryPath() {
  const packaged = __dirname.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return path.join(packaged, 'vendor', 'winloop', 'ApplicationLoopback.exe');
}

/**
 * 播放器名 → 进程名。按顺序匹配，命中即用。
 *
 * 左边是 `SourceAppUserModelId` 里的特征片段（小写），右边是可能出现的进程名
 * （不带 .exe）。这张表只用来补「名字对不上」的那几种：打包分发的应用
 * （网易云、Apple Music 那种）进程名和 AUMID 常常毫无字面重合。
 */
const ALIASES = [
  ['zunemusic', ['Music.UI', 'Music', 'Microsoft.Media.Player']],
  ['media.player', ['Microsoft.Media.Player', 'MediaPlayer']],
  ['applemusic', ['AppleMusic', 'Music']],
  ['cloudmusic', ['CloudMusic']],
  ['qqmusic', ['QQMusic']],
  ['spotify', ['Spotify']],
  ['foobar', ['foobar2000']],
  ['potplayer', ['PotPlayerMini64', 'PotPlayerMini', 'PotPlayer']],
  ['itunes', ['iTunes']],
  ['msedge', ['msedge']],
  ['chrome', ['chrome']],
  ['firefox', ['firefox']],
];

const stripExe = (name) => String(name || '').toLowerCase().replace(/\.exe$/, '');

/**
 * 从 `tasklist /fo csv /nh` 的结果里挑出目标进程。纯函数，单测直接喂字符串。
 *
 * `list` 形如 `[{ name: 'CloudMusic.exe', pid: 1234 }, ...]`；
 * `app` 是 now-playing 给的 `SourceAppUserModelId`，可能是
 * `Spotify.exe`、`cloudmusic.exe`，也可能是 `Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic`。
 *
 * 宁可返回 null 也不猜：抓错进程等于把别人的声音当外部音乐，避让会莫名其妙。
 */
function pickProcessForApp(list, app) {
  const raw = String(app || '').trim();
  if (!raw || !Array.isArray(list) || !list.length) return null;
  const lower = raw.toLowerCase();

  for (const [key, names] of ALIASES) {
    if (!lower.includes(key)) continue;
    for (const name of names) {
      const hit = list.find((item) => stripExe(item.name) === stripExe(name));
      if (hit) return hit;
    }
  }

  // AUMID 的壳：`Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic` → 取包名与 app id 两截。
  const withoutAppId = raw.split('!')[0];
  const withoutFamily = withoutAppId.split('_')[0];
  const candidates = [raw, withoutAppId, withoutFamily].map(stripExe).filter(Boolean);

  for (const candidate of candidates) {
    const hit = list.find((item) => stripExe(item.name) === candidate);
    if (hit) return hit;
  }

  /**
   * 到这儿还没命中的语义是「认不出来」，返回 null，**不做模糊包含匹配**。
   *
   * 早先这里写过一条「名字互相包含就算命中」，看着宽容，实际会咬人：
   * 本机没装 Edge 时把它匹配到了 `msedgewebview2.exe`（`msedge` 是它的前缀），
   * 于是抓了一路永远静音的进程，界面表现是「接上了但没声音」——比明确失败更难查。
   * 现在认不出来就老实返回 null，上层退到虚拟声卡并如实说明。
   * 新播放器名字对不上时，往上面的 ALIASES 加一条，别恢复模糊匹配。
   */
  return null;
}

/**
 * 当前所有进程的 `[{ name, pid }]`。
 *
 * 用 tasklist 而不是 Node 侧的 `process` 列表：Electron 里拿不到别的进程名，
 * 而这些播放器多半是独立进程。`tasklist /fo csv /nh` 每行形如
 * `"CloudMusic.exe","1234","Console","1","123,456 K"`。
 */
function listProcesses() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error || !stdout) { resolve([]); return; }
      const rows = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const cells = line.split('","').map((cell) => cell.replace(/^"|"$/g, ''));
        if (cells.length < 2) continue;
        const pid = Number(cells[1]);
        if (Number.isFinite(pid)) rows.push({ name: cells[0], pid });
      }
      resolve(rows);
    });
  });
}

/** 目标进程还在不在。`process.kill(pid, 0)` 只是探活，不真的发信号。 */
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 裸 PCM 的 RMS，归一到 0..1（int16 满量程 = 1）。和 mac 那边推的量纲一致。 */
function rmsOf(buffer) {
  const samples = Math.floor(buffer.length / 2);
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const value = buffer.readInt16LE(i * 2) / INT16_FULL;
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

class SystemAudioWin {
  constructor({ isMainWindow }) {
    this.isMainWindow = isMainWindow;
    this.sender = null;
    this.app = '';
    /** 当前抓的是哪个 pid，用来判断「同一个目标就别重建子进程」。 */
    this.pid = null;
    this.child = null;
    /** 还没凑够两个字节的半截样本（PCM 块可以落在任意字节边界上）。 */
    this.rest = Buffer.alloc(0);
    this.lastDataAt = 0;
    this.lastCheckAt = 0;
    this.arming = false;
    this.lastEmitAt = 0;
    this.emitTimer = null;
    this.retryTimer = null;
    this.stopping = false;
    this.state = '';
  }

  /** 只在状态真的变了时发——每 200ms 一条状态消息会把通道淹了。 */
  sendState(payload) {
    const key = JSON.stringify(payload);
    if (key === this.state) return;
    this.state = key;
    this.post('line:state', payload);
  }

  post(channel, payload) {
    const sender = this.sender;
    if (!sender || sender.isDestroyed?.()) return;
    if (this.isMainWindow && !this.isMainWindow(sender)) return;
    try { sender.send(channel, payload); } catch { /* 页面已经走了 */ }
  }

  postLevel(level) {
    const value = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    this.post('line:level', value);
  }

  watch(sender, app) {
    const next = String(app || '');
    this.sender = sender;
    // 同一个播放器重复 watch（App 每次 now-playing 快照都会重指）就别重建子进程。
    if (next === this.app && (this.child || this.retryTimer)) return true;
    this.app = next;
    this.stopChild();
    this.stopping = false;
    this.state = '';
    void this.arm();
    return true;
  }

  /**
   * 解析 pid 并起子进程。**必须防重入**：App 每拿到一份 now-playing 快照就可能 watch/retry
   * 一次，而 listProcesses 是异步的，两次并发的 arm 会各自 spawn 一个，互相 stopChild 把
   * 对方刚设好的 this.child 清掉，实测会出现两个 ApplicationLoopback.exe 咬同一个 pid。
   */
  async arm() {
    if (this.stopping || this.arming) return;
    this.arming = true;
    try {
      await this.armOnce();
    } finally {
      this.arming = false;
    }
  }

  async armOnce() {
    if (this.stopping) return;
    const rows = await listProcesses();
    if (this.stopping) return;
    const hit = pickProcessForApp(rows, this.app);
    if (!hit) {
      // 没找到不等于失败：播放器可能还没打开，或者这轮 now-playing 是浏览器之类的
      // 无关来源。报「待命」让上层别弹错误，过几秒再看。
      this.sendState({ ok: true, reason: 'idle' });
      this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.arm(); }, RETRY_MS);
      if (this.retryTimer.unref) this.retryTimer.unref();
      return;
    }
    this.startChild(hit.pid);
  }

  startChild(pid) {
    this.stopChild();
    this.pid = pid;
    let child;
    try {
      child = spawn(binaryPath(), [String(pid)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      this.sendState({ ok: false, reason: 'missing', detail: String(error && error.message) });
      return;
    }
    this.child = child;
    this.lastDataAt = Date.now();
    this.sendState({ ok: true });

    child.stdout.on('data', (chunk) => this.onData(chunk));
    // stderr 只在失败时有内容（比如 pid 不存在）。留着做诊断，不往界面上抛。
    child.stderr.on('data', () => {});
    child.on('error', () => {
      this.sendState({ ok: false, reason: 'missing' });
    });
    child.on('exit', () => {
      // 只清自己那份：并发/重连时 this.child 可能已经换成新子进程了。
      if (this.child !== child) return;
      this.child = null;
      this.pid = null;
      if (this.stopping) return;
      // 自己挂了（目标进程退出、exe 缺失）——回待命，下一轮再看。
      this.sendState({ ok: false, reason: 'error' });
      this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.arm(); }, RETRY_MS);
      if (this.retryTimer.unref) this.retryTimer.unref();
    });

    this.emitTimer = setInterval(() => this.tick(), SILENCE_TICK_MS);
    if (this.emitTimer.unref) this.emitTimer.unref();
  }

  onData(chunk) {
    const buffer = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const usable = buffer.length - (buffer.length % 2);
    this.rest = buffer.subarray(usable);
    if (!usable) return;
    this.lastDataAt = Date.now();
    const now = Date.now();
    // 90ms 一帧：更密只是在喂 IPC，避让包络本身没那么快。
    if (now - this.lastEmitAt < EMIT_MS) return;
    this.lastEmitAt = now;
    this.postLevel(rmsOf(buffer.subarray(0, usable)));
  }

  /**
   * 每 250ms 跑一次：静音看门狗 + 目标进程探活。
   *
   * 为什么需要探活：process loopback 抓的是「那个 pid 的进程树」，**目标进程退出后
   * 子进程不会自己结束**（实测：关掉 PotPlayer 再开一个新的，抓取子进程仍然咬着旧
   * pid 不放，一直输出全零）。而用户重启播放器时 now-playing 给的 app 名字没变
   * （还是 `PotPlayerMini64.exe`），`watch()` 的去重会直接返回，于是永远抓不到声音。
   * 所以这里每 3 秒看一眼目标还在不在，不在就重新解析 pid 重连。
   */
  tick() {
    if (Date.now() - this.lastCheckAt >= RECHECK_MS) {
      this.lastCheckAt = Date.now();
      if (this.pid && !alive(this.pid)) {
        this.stopChild();
        if (!this.stopping) void this.arm();
        return;
      }
    }
    if (Date.now() - this.lastDataAt <= SILENCE_MS) return;
    if (Date.now() - this.lastEmitAt < SILENCE_TICK_MS) return;
    this.lastEmitAt = Date.now();
    this.postLevel(0);
  }

  stopChild() {
    if (this.emitTimer) { clearInterval(this.emitTimer); this.emitTimer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const child = this.child;
    this.child = null;
    this.pid = null;
    this.rest = Buffer.alloc(0);
    if (!child) return;
    try { child.stdin.end(); } catch { /* 已经关了 */ }
    try { child.kill(); } catch { /* 已经退了 */ }
  }

  stop() {
    this.stopping = true;
    this.stopChild();
    this.sender = null;
    this.app = '';
    this.state = '';
  }
}

/**
 * 挂上这套 IPC。签名与 electron/system-audio-sck.cjs 的 `attachSystemAudio` 一致，
 * 由 electron/system-audio.cjs 按平台挑一个——调用方（main.cjs）不需要知道平台差异。
 */
function attachSystemAudio(options) {
  const instance = new SystemAudioWin(options);
  return {
    watch: (sender, app) => instance.watch(sender, app),
    stop: () => instance.stop(),
  };
}

module.exports = { attachSystemAudio, pickProcessForApp, rmsOf, binaryPath };
