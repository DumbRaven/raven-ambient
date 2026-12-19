/**
 * Windows 上「外部播放器」音频的抓取（WASAPI process loopback）。
 *
 * 这是 mac 那条 ScreenCaptureKit 路的 Windows 对应物，职责也一样：**只推电平**，
 * 不把外部音乐拉进我们自己的音频图。理由见 src/system-audio-bridge.ts 顶部的注释。
 *
 * process loopback 按进程树抓一份副本，不动系统输出设备。应用音量则通过
 * NowPlaying.exe 的 --volume 模式，读写 Windows 混音器中这个播放器的会话。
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
const os = require('node:os');
const windowsBuild = process.platform === 'win32' ? Number(os.release().split('.')[2]) : 0;

/** 一帧电平最多多久推一次。和 mac 那边保持一致，免得两边手感和门限口径不同。 */
const EMIT_MS = 90;
/** 多久没收到数据就认定「播放器没在放声音」，推 0 让避让退回来。 */
const SILENCE_MS = 1500;
/** 每个检查周期判断是否需要将最后一次有效电平归零。 */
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
const INT16_FULL = 32768;

/**
 * 二进制的位置。
 *
 * **不能在 asar 里**：可执行文件塞进 asar 之后没法 spawn。所以 package.json 的
 * `asarUnpack` 里列了它，打包后实际在 `app.asar.unpacked/electron/vendor/winloop/`。
 * 用字符串替换而不是 `app.isPackaged`：开发态也存在「用 asar 跑」的调试场景，
 * 按路径形态判断两种情况都能过（和 electron/audio-tap.cjs 同一套写法）。
 */
const runtimeDir = __dirname.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
function binaryPath() {
  return path.join(runtimeDir, 'vendor', 'winloop', 'ApplicationLoopback.exe');
}

/**
 * 播放器名 → 进程名。按顺序匹配，命中即用。
 *
 * 左边是 `SourceAppUserModelId` 里的特征片段（小写），右边是可能出现的进程名
 * （不带 .exe）。这张表只用来补「名字对不上」的那几种：打包分发的应用
 * （网易云、Apple Music 那种）进程名和 AUMID 常常毫无字面重合。
 */
const ALIASES = [
  ['zunemusic', ['Microsoft.Media.Player', 'Music.UI']],
  ['media.player', ['Microsoft.Media.Player', 'MediaPlayer']],
  ['applemusic', ['AppleMusic']],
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
  // 桌面程序由完整镜像名或已知别名确定，ChromeHelper.exe 不能改到 Chrome 的音量。
  const executable = lower.endsWith('.exe') ? stripExe(path.win32.basename(raw)) : '';
  if (executable) {
    const exact = list.find(item => stripExe(item.name) === executable);
    if (exact) return exact;
  }

  for (const [key, names] of ALIASES) {
    if (executable ? executable !== key : !lower.includes(key)) continue;
    for (const name of names) {
      const hit = list.find((item) => stripExe(item.name) === stripExe(name));
      if (hit) return hit;
    }
  }
  if (executable) return null;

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
   * 认不出来时保持待命，待播放器启动后重新匹配。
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
function listProcesses(signal) {
  return new Promise((resolve) => {
    execFile('tasklist', ['/fo', 'csv', '/nh'], { signal, timeout: 2500, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error || !stdout) { resolve(null); return; }
      const rows = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const cells = line.split('","').map((cell) => cell.replace(/^"|"$/g, ''));
        if (cells.length < 2) continue;
        const pid = Number(cells[1]);
        if (Number.isInteger(pid) && pid > 0) rows.push({ name: cells[0], pid });
      }
      resolve(rows.length ? rows : null);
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
    this.target = null;
    this.child = null;
    this.rest = Buffer.alloc(0);
    this.lastDataAt = 0;
    this.lastCheckAt = 0;
    this.lastEmitAt = 0;
    this.emitTimer = null;
    this.retryTimer = null;
    this.lookup = null;
    this.state = null;
    this.volumeJob = null;
    this.volumeQueue = Promise.resolve();
    this.volumeRevision = 0;
    this.silentVolume = false;
  }

  sendState(ok, reason) {
    // 音量为 0 或暂停时可能没有 PCM。只要仍绑定进程，用户就要能把音量调回来。
    const app = this.target ? this.app : '';
    if (this.state?.reason === reason && this.state.ok === ok && this.state.app === app) return;
    this.state = { ok, reason, app };
    this.post('line:state', this.state);
  }

  post(channel, payload) {
    const sender = this.sender;
    if (!sender || sender.isDestroyed?.()) return;
    if (this.isMainWindow && !this.isMainWindow(sender)) return;
    try { sender.send(channel, payload); } catch { /* 窗口正在关闭 */ }
  }

  watch(sender, app) {
    if (!sender || sender.isDestroyed?.() || (this.isMainWindow && !this.isMainWindow(sender))) return false;
    const next = String(app || '').trim();
    if (sender === this.sender && next === this.app && (this.lookup || this.child || this.retryTimer)) {
      // 重新挂上的页面需要立刻知道当前状态，即使我们已经在跟随同一个播放器。
      if (this.state) this.post('line:state', this.state);
      return true;
    }
    this.stopChild();
    this.sender = sender;
    this.app = next;
    this.state = null;
    this.post('line:level', 0);
    if (!next) this.sendState(true, 'idle');
    else if (windowsBuild < 19041) this.sendState(false, 'unsupported');
    else void this.arm();
    return true;
  }

  async arm() {
    // 旧的进程表即使在 A → B → A 之后才到，也不能用它去启动新的抓取。
    const lookup = new AbortController();
    this.lookup = lookup;
    const rows = await listProcesses(lookup.signal).catch(() => null);
    if (this.lookup !== lookup) return;
    this.lookup = null;
    if (!rows) {
      this.failed('error');
      return;
    }
    const target = pickProcessForApp(rows, this.app);
    if (!target) {
      this.sendState(true, 'idle');
      this.retry();
      return;
    }
    this.startChild(target);
  }

  retry() {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.arm();
    }, RETRY_MS);
    this.retryTimer.unref?.();
  }

  failed(reason) {
    this.stopChild();
    this.post('line:level', 0);
    this.sendState(false, reason);
    if (reason === 'error') this.retry();
  }

  startChild(target) {
    let child;
    try {
      child = spawn(binaryPath(), [String(target.pid)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      this.failed(error.code === 'ENOENT' ? 'missing' : 'error');
      return;
    }
    this.child = child;
    this.target = target;
    this.lastCheckAt = Date.now();
    // spawn 只说明程序已启动。暂停时可能没有任何 PCM，收到首块才标为 live。
    child.on('spawn', () => {
      if (this.child === child) this.sendState(true, 'idle');
    });
    child.stdout.on('data', chunk => {
      if (this.child === child) this.onData(chunk);
    });
    // 辅助程序把初始化错误写到 stderr，有的版本随后会阻塞在 getchar()。
    const failure = error => {
      if (this.child !== child) return;
      if (error?.code === 'ENOENT') {
        this.failed('missing');
        return;
      }
      // 部分旧版 Windows 10 能用回环，微软列出的正式支持起点是 build 20348。
      this.failed(!this.lastEmitAt && windowsBuild < 20348 ? 'unsupported' : 'error');
    };
    child.stderr.on('data', failure);
    child.stdin.on?.('error', failure);
    child.on('error', failure);
    child.on('exit', failure);
    this.emitTimer = setInterval(() => this.tick(), SILENCE_TICK_MS);
    this.emitTimer.unref?.();
  }

  onData(chunk) {
    // stdout 的两个相邻块可能各持有 int16 样本的一半。
    const buffer = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const usable = buffer.length - (buffer.length % 2);
    this.rest = buffer.subarray(usable);
    if (!usable) return;
    const now = Date.now();
    this.lastDataAt = now;
    // Windows 会记住上次在音量合成器中设的 0%，重启应用后首次出声也要读一次。
    if (!this.lastEmitAt && !this.volumeJob) void this.volume(this.app);
    this.sendState(true, 'live');
    if (this.lastEmitAt && now - this.lastEmitAt < EMIT_MS) return;
    this.lastEmitAt = now;
    if (!this.silentVolume) this.post('line:level', rmsOf(buffer.subarray(0, usable)));
  }

  tick() {
    const now = Date.now();
    // 播放器重启后，原来的回环进程可能仍向旧 pid 输出全零。
    if (now - this.lastCheckAt >= RECHECK_MS) {
      this.lastCheckAt = now;
      if (!alive(this.target?.pid)) {
        this.stopChild();
        this.post('line:level', 0);
        this.sendState(true, 'idle');
        void this.arm();
        return;
      }
      // 已入队的 PCM 不一定立即反映静音。低频复查让系统混音器调回音量也能恢复避让。
      if (this.silentVolume && this.lastDataAt && !this.volumeJob) void this.volume(this.app);
    }
    if (this.lastDataAt && now - this.lastDataAt > SILENCE_MS) {
      this.lastDataAt = 0;
      this.post('line:level', 0);
      this.sendState(true, 'idle');
    }
  }

  /** 音量跟着正在抓取的进程走。滑杆连续拖动时只保留最后一个待写值。 */
  async volume(app, value) {
    const target = this.target;
    if (!target || this.app !== app || !this.child) return null;
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 100)) return null;
    if (value !== undefined) this.volumeRevision++;
    const revision = this.volumeRevision;
    this.volumeQueue = this.volumeQueue.then(() => {
      if (target !== this.target || revision !== this.volumeRevision) return null;
      const args = ['--volume', String(target.pid), target.name];
      if (value !== undefined) args.push(String(Math.round(value)));
      const exe = path.join(runtimeDir, 'nowplaying', 'NowPlaying.exe');
      return new Promise(resolve => {
        this.volumeJob = execFile(exe, args, { windowsHide: true, timeout: 2000 }, (error, stdout) => {
          if (target !== this.target) return resolve(null);
          this.volumeJob = null;
          const result = Number(stdout);
          if (error || !stdout?.trim() || !Number.isInteger(result) || result < 0 || result > 100) return resolve(null);
          this.silentVolume = result === 0;
          if (this.silentVolume) this.post('line:level', 0);
          resolve(result);
        });
      });
    }).catch(() => null);
    return this.volumeQueue;
  }

  stopChild() {
    this.lookup?.abort();
    this.lookup = null;
    this.volumeJob?.kill();
    this.volumeJob = null;
    this.silentVolume = false;
    if (this.emitTimer) clearInterval(this.emitTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.emitTimer = null;
    this.retryTimer = null;
    this.lastDataAt = 0;
    this.lastEmitAt = 0;
    const child = this.child;
    this.child = null;
    this.target = null;
    this.rest = Buffer.alloc(0);
    if (!child) return;
    try { child.stdin.end(); } catch { /* 已经关了 */ }
    try { child.kill(); } catch { /* 已经退了 */ }
  }

  stop() {
    this.stopChild();
    this.post('line:level', 0);
    this.sender = null;
    this.app = '';
    this.state = null;
  }
}

function attachSystemAudio(options) {
  const instance = new SystemAudioWin(options);
  return {
    watch: (sender, app) => instance.watch(sender, app),
    stop: () => instance.stop(),
    volume: (app, value) => instance.volume(app, value),
  };
}

module.exports = { attachSystemAudio, pickProcessForApp, rmsOf, binaryPath };
