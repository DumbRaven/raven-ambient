/**
 * macOS 上兼容旧版的 Core Audio tap。Windows 优先用 WASAPI 进程回环，
 * macOS 优先用 ScreenCaptureKit。原生模块缺失或不支持、且未找到兼容输入时
 * 才尝试这里的辅助程序。早期排除过两条浏览器路径：
 *
 *   1. Electron 的 `audio: 'loopback'` —— electron.d.ts 原文写明只支持 Windows。
 *      在 darwin 上给这个值，拿到的是 readyState 立刻为 ended 的死轨。
 *   2. `setDisplayMediaRequestHandler(..., { useSystemPicker: true })` ——
 *      Aqua 会话下 getDisplayMedia 直接超时，连 video 都起不来。
 *
 * 所以走 Core Audio process tap：`vendor/audiotee` 是个第三方预编译二进制
 * （MIT，见同目录 NOTICE），它把系统音频以裸 PCM 写到 stdout。我们做的只是
 * 把它接进来，不碰音频驱动、不要内核扩展。
 *
 * 完整实验记录在 docs/macOS-实测记录.md 第 5.4 节。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** 与页面侧约定好的格式。改这里要同步改 src/audio-tap.ts 的 AudioData 构造。 */
const SAMPLE_RATE = 48000;
const CHANNELS = 1;
const BYTES_PER_SAMPLE = 2; // audiotee 输出 16-bit 有符号小端
const CHUNK_MS = 200;

/**
 * 每个音频块的上限，超过就丢。
 *
 * IPC 是有序的，积压起来只会让「现在听到的声音」越来越晚到，最后变成回音。
 * 45 块 ≈ 9 秒，正常永远撞不到；撞到了说明渲染进程卡住了，那时候丢掉旧数据
 * 比让它追上来更接近用户预期。
 */
const MAX_QUEUE = 45;

/**
 * 起进程之后等多久才认定「没收到声音」。
 *
 * 为什么需要这个数：权限拿没拿到，我们**没法提前问**——
 * `systemPreferences.askForMediaAccess` 只接受 'microphone' / 'camera'，
 * 传 'screen' 会抛 `Error: Invalid media type`（实测，见 docs 第 5.4 节）；
 * audiotee 自己的 README 也写明它没有能力预检那个权限，拿不到时它会
 * 「安安静静地录一段全零」。所以唯一的判据是**真的有没有字节不为零**。
 *
 * 2.5 秒足够覆盖起进程 + Core Audio 建 tap 的时间，又不至于让用户对着
 * 一个没有任何反馈的开关发呆。
 */
const SIGNAL_GRACE_MS = 2500;

/**
 * 二进制的路径。
 *
 * **不能在 asar 里**：可执行文件被塞进 asar 之后没法被 spawn。
 * 所以 scripts/package-mac.cjs 把它列在 asarUnpack 里，打包后实际位置是
 * `app.asar.unpacked/electron/vendor/audiotee`。开发时直接读仓库里的那份。
 *
 * 这里用字符串替换而不是 `app.isPackaged` 判断：开发态也存在「用 asar 跑」
 * 的调试场景，按路径形态判断两种情况都能过。
 */
function binaryPath() {
  const packaged = __dirname.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return path.join(packaged, 'vendor', 'audiotee');
}

/**
 * 抓取器。全局只有一个实例——tap 本身就是系统级的，起两个没有意义，
 * 而且两个进程同时读同一路系统音频会互相抢。
 */
class AudioTap {
  constructor() {
    this.child = null;
    this.target = null;
    this.pending = 0;
    /** 上一次推给页面的状态，用于只在变化时发送（每 200ms 一条状态消息会把通道淹了）。 */
    this.state = '';
    /** 子进程活过一次之后是否被我们自己停掉。用来区分「用户关了」和「它自己崩了」。 */
    this.stopping = false;
    /**
     * 意图号。每收到一次 start/stop 就 +1。
     *
     * 因为 start 里要等一次异步的权限询问，慢的那次回来时用户的意图可能已经变了
     * （点了开又立刻点关）。比对这个号就能把过期的意图丢掉，不会出现
     * 「关了之后进程又被拉起来」。
     */
    this.intent = 0;
    /**
     * 起进程之后有没有见过非零样本。
     *
     * 这是判断「权限到底有没有」的唯一可靠证据。见 SIGNAL_GRACE_MS 的注释：
     * 问不了权限，只能看数据。
     */
    this.loud = false;
    /** 宽限期计时器：到点还没见到非零样本就报 silent。 */
    this.grace = null;
  }

  /** 页面上显示什么由这个决定：live 表示真的有音频在流。 */
  report(next, reason = '') {
    if (next === this.state && !reason) return;
    this.state = next;
    // 带上状态名本身，不只给一个 live 布尔。
    //
    // 页面侧靠它分辨「进程起来了但还没声音」（starting / silent）与
    // 「已经有结论」（denied / error）。只给 live 的话这几类都是 false，
    // 页面只能猜，猜错的代价是「显示已接通，然后永远没有声音」。
    this.post({ type: 'state', live: next === 'live', state: next, reason });
  }

  post(message) {
    const target = this.target;
    if (!target || target.isDestroyed()) return;
    target.send('tap:chunk', message);
  }

  /**
   * 起一个抓取进程。
   *
   * 返回 false 表示「这条路这次没成」。具体是哪种没成，页面靠紧接着收到的
   * state 消息分辨——三种结局各不相同，不能混成一句「没声音」：
   *
   *   unsupported —— 不是 mac。页面据此退回虚拟声卡那条老路（Windows 正常情况）。
   *   denied      —— 用户拒绝了系统音频录制权限。这是**可解释的失败**，
   *                  页面要给出去哪开的指引，而不是让用户对着「打开了但没声」发呆。
   *   missing     —— 包里没带二进制。属于打包事故，不该在用户机上出现。
   */
  async start(target) {
    this.target = target;
    if (process.platform !== 'darwin') {
      this.report('unsupported', '系统音频抓取只在 macOS 上可用');
      return false;
    }
    // 同一个页面重复点开关：不重启进程，只把数据改发到新的页面对象上。
    // 主窗口刷新过一次之后 webContents 会换，但进程还能用，省一次重启。
    if (this.child) return true;

    const bin = binaryPath();
    if (!fs.existsSync(bin)) {
      this.report('missing', '安装包里缺少音频抓取程序');
      return false;
    }

    // 立刻报一句「正在起」，让页面知道抓取这条路在这台机器上是成立的
    // （平台对、二进制在），可以先把 MediaStream 建起来交给音频图。
    // 至于后面有没有声音，是另一件事——由 live / silent 两条状态回答。
    this.report('starting', '');

    // 发行包在打包时设置了权限。仅源码启动时兼容缺少可执行位的 checkout。
    if (!__dirname.includes('app.asar')) {
      try { fs.chmodSync(bin, 0o755); } catch { /* 交给 spawn 报错 */ }
    }

    this.stopping = false;
    const child = spawn(bin, [
      '--sample-rate', String(SAMPLE_RATE),
      // 块太小时 IPC 消息量上去了，太大时起播延迟明显。200ms 是两者都能忍的中间值。
      '--chunk-duration', String(CHUNK_MS / 1000),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    child.stdout.on('data', chunk => { if (this.child === child) this.feed(chunk); });

    // stderr 必须消费掉。audiotee 把日志写在这里（stdout 只放裸 PCM），
    // 不读的话管道写满会把它阻塞住——表现是「抓了几秒就不动了」，很难查。
    let tail = '';
    child.stderr.on('data', data => {
      tail = (tail + String(data)).slice(-400);
    });

    child.on('error', error => {
      if (this.child !== child) return;
      this.clearGrace();
      this.child = null;
      this.report('error', error.message);
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.clearGrace();
      this.child = null;
      // 我们自己停的就不报错。用户关掉开关还看到一句红字是最讨厌的。
      if (this.stopping) { this.report('idle'); return; }
      // 没授权的时候 audiotee 不一定退出，但权限被撤销、或系统音频服务重启时它会退。
      // 把 stderr 尾巴带上，日志里能看出是哪一种。
      this.report('error', tail.trim() || `抓取程序退出了（${signal || code}）`);
    });

    this.child = child;

    // 状态先报 starting（上面已经报过），这里只起宽限期。
    //
    // 为什么不在 spawn 成功时报 live：进程起来了不等于抓得到声音。
    // 没权限时 audiotee 照样正常启动、正常输出 200ms 一块的 PCM，只是每块全是零
    // ——它自己的 README 写着「至少一些常见终端会安安静静地录一段全零」。
    // 报 live 会让界面显示「已接上」，然后用户永远没有声音，而日志一行错都没有。
    this.loud = false;
    this.grace = setTimeout(() => {
      this.grace = null;
      if (!this.loud) this.report('silent', '没有收到声音，可能缺少系统音频录制权限');
    }, SIGNAL_GRACE_MS);
    this.grace.unref?.();

    return true;
  }

  /** 清掉宽限期计时器。stop / exit / error 三条路都要清，否则它会去动已经没了的进程。 */
  clearGrace() {
    if (this.grace) {
      clearTimeout(this.grace);
      this.grace = null;
    }
  }

  /**
   * 把 stdout 的字节流切成整块推给页面。
   *
   * 必须自己攒：管道给的是任意长度的片段，一次 data 可能是 1 字节也可能是 3 块半。
   * 没有这一点，页面那边拿到的字节永远对不齐 16 位样本的边界，声音会全是噪声。
   */
  feed(chunk) {
    const buffer = Buffer.isBuffer(this.pending) ? Buffer.concat([this.pending, chunk]) : chunk;
    let offset = 0;

    const chunkBytes = (SAMPLE_RATE * CHUNK_MS / 1000) * CHANNELS * BYTES_PER_SAMPLE;
    while (buffer.length - offset >= chunkBytes) {
      const piece = buffer.subarray(offset, offset + chunkBytes);
      offset += chunkBytes;
      this.inspect(piece);
      this.push(piece);
    }

    this.pending = offset ? buffer.subarray(offset) : buffer;
    // 半个样本永远凑不齐的情况：说明流的格式和我们假设的不一样
    // （audiotee 升级改了位深/声道）。留着这一个字节只会让后面全部错位。
    if (this.pending.length === 1) this.pending = Buffer.alloc(0);
  }

  /**
   * 看一眼这块字节里有没有声音，第一次见到就报 live。
   *
   * 这是整个文件里唯一的「权限判断」——没有 API 能提前问，只能看数据。
   * 扫描到第一个非零字节就提前返回：一块 19200 字节里只要有一个非零，就说明
   * 这条采集链是通的，没必要扫完。
   */
  inspect(piece) {
    if (this.loud) return;
    for (let i = 0; i < piece.length; i += 1) {
      if (piece[i] !== 0) {
        this.loud = true;
        this.clearGrace();
        this.report('live', '');
        return;
      }
    }
  }

  push(piece) {
    const target = this.target;
    if (!target || target.isDestroyed()) return;
    // 结构化克隆会把 Buffer 变成 Uint8Array，页面侧拿到的是普通数组视图，
    // 比传数组快得多，也省掉一次 JSON 序列化。
    const bytes = new Uint8Array(piece.buffer.slice(piece.byteOffset, piece.byteOffset + piece.byteLength));
    target.send('tap:chunk', { type: 'pcm', sampleRate: SAMPLE_RATE, channels: CHANNELS, bytes });
  }

  stop() {
    this.stopping = true;
    this.clearGrace();
    const child = this.child;
    this.child = null;
    this.pending = 0;
    this.state = '';
    this.target = null;
    if (!child) return;
    // SIGTERM 够用：它只是不写 stdout 了。SIGKILL 留给下面的兜底，
    // 因为卡在 Core Audio 调用里的时候它对 SIGTERM 没有反应。
    try { child.kill('SIGTERM'); } catch { /* 已经退了 */ }
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已经退了 */ } }, 2000);
    killTimer.unref();
  }
}

/**
 * 问一次「能不能录系统声音」。
 *
 * 用 `systemPreferences.askForMediaAccess` 而不是页面的 `getDisplayMedia`：
 * 后者会真的去起一条采集流，起失败时留给我们的信息只有一句 AbortError
 * （本轮实测就是这样，见 docs/macOS-实测记录.md 第 5.4 节）。
 * `askForMediaAccess` 只问权限，不建流，失败原因也干净。
 *
 * ⚠ 它接受的值只有那几种，'screen' 是其中唯一与系统音频录制相关的。
 * 授权过之后立刻返回 true，不会重复弹窗——所以每次启动都问是安全的。
 */
async function askScreen() {
  try {
    const { systemPreferences } = require('electron');
    if (typeof systemPreferences?.getMediaAccessStatus !== 'function') return true;
    // 已经拒过一次的机器上 askForMediaAccess 不会再弹窗，只会返回 false。
    // 那种情况由页面侧引导用户去系统设置里手动开。
    if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return true;
    return await systemPreferences.askForMediaAccess('screen');
  } catch {
    // 拿不到这个 API（旧版 Electron、或非 mac）时不阻断：让抓取进程自己去试，
    // 它那边读到全零，页面会显示「收到但没有声音」这一类状态。
    return true;
  }
}

/**
 * 挂上两个通道。
 *
 * 只接受主窗口发来的 start/stop：子窗口（番茄钟、桌面放映窗）也会加载
 * preload，但它们不该能起停系统级抓取——那属于「谁在用谁负责」，而使用方只有主窗口。
 */
function attachAudioTap({ isMainWindow }) {
  const tap = new AudioTap();

  const { ipcMain } = require('electron');
  ipcMain.on('tap:start', event => {
    if (!isMainWindow(event.sender)) return;
    // start 现在要等一次权限询问，是异步的；期间用户可能又点了关。
    // 用一条递增的意图号挡住「点了开、又点关、开的那次晚回来又把进程拉起来」。
    tap.intent += 1;
    const mine = tap.intent;
    void tap.start(event.sender).then(ok => {
      if (mine !== tap.intent) return;
      if (!ok) return; // 起不来说明平台、权限或二进制有问题，状态已经发回去了
      event.sender.once('destroyed', () => { if (tap.target === event.sender) tap.stop(); });
    });
  });
  ipcMain.on('tap:stop', event => {
    if (!isMainWindow(event.sender)) return;
    tap.intent += 1;
    tap.stop();
  });

  return { stop: () => tap.stop() };
}

module.exports = { attachAudioTap, binaryPath, SAMPLE_RATE, CHANNELS, CHUNK_MS };
