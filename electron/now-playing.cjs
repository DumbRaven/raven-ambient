// 正常启动走 preload IPC，未安装 preload 的探针保留 outbox 轮询。
// Windows 调度内置 SMTC 辅助程序，Mac 由 now-playing-mac.cjs 选择内置或系统工具。
const { spawn } = require('node:child_process');
const { ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
// 子窗口判据与 media.cjs 共用一份实现。**这个 require 不能省**：这个文件里
// 有两处 `isSubWindow(...)`，从前它既没定义也没 require 进来，于是
// attachNowPlaying 的 400ms 轮询每跑一次就抛一个 UnhandledPromiseRejection
// （`ReferenceError: isSubWindow is not defined`），外部音乐在「页面还没用
// preload 说过话」的那几百毫秒里取不到。Windows 上同样存在，只是窗口小、
// 多数时候没人注意到。
const { isSubWindow } = require('./sub-window.cjs');

const EMPTY = { app: '', title: '', artist: '', album: '', status: 'None', playing: false, cover: '' };
// 页面把动作写进这个数组，主进程来取。见 src/now-playing-bridge.ts 的说明。
const OUTBOX = 'window.__ravenNowPlayingOutbox';

// 打包后 exe 在 app.asar 里？不行——asar 里的文件不能直接执行，得解包。
// 所以用 asarUnpack 把它放到 app.asar.unpacked，这里按两种布局各找一次。
function exePath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'electron', 'nowplaying', 'NowPlaying.exe'),
    path.join(__dirname, 'nowplaying', 'NowPlaying.exe'),
  ];
  return candidates.find((file) => file && fs.existsSync(file)) || '';
}

const IS_MAC = process.platform === 'darwin';

class NowPlayingBridge {
  constructor() {
    this.child = null;
    this.retry = null;
    this.buffer = '';
    this.target = null;
    // 最后一次推给页面的快照。页面切走再切回来时发 'ping'，直接把这份重发一遍，
    // 不用等辅助程序下一次变化（一首歌可能播好几分钟都不变）。
    this.last = EMPTY;
    /** 页面有没有用 preload 发过动作。详见 handle() 的注释。 */
    this.viaIpc = false;
    /**
     * macOS 的后端。**惰性 require**：这个文件只在 darwin 上有意义，
     * 在 Windows 上连加载都省了，也避免它那句「依赖可能随时失效」的注释
     * 被误读成 Windows 的行为。
     * @type {import('./now-playing-mac.cjs').MacBackend | null}
     */
    this.mac = null;
  }

  /**
   * 页面通过 preload 进来的动作。走这条就不再需要轮询 outbox。
   *
   * 与 `attachNowPlaying` 里那个 400ms 循环是同一个分发逻辑，
   * 只是入口不同：那边从页面数组里取，这边直接从 IPC 参数来。
   */
  async accept(webContents, action) {
    this.viaIpc = true;
    if (typeof action !== 'string') return;
    if (action === 'start') this.start(webContents);
    else if (action === 'ping') this.replay(webContents);
    else if (action === 'stop') this.stop();
    else this.send(action);
  }

  /** 把手上这份快照立刻重发给页面。 */
  replay(webContents) {
    this.handle(webContents || this.target, this.last);
  }

  handle(webContents, payload) {
    this.last = payload;
    if (!webContents || webContents.isDestroyed()) return;
    // 只走一条路：页面用 preload 发过动作（accept）就走 IPC，否则用旧的全局量。
    // 两条一起发会让页面把同一份快照处理两次——`listenNowPlaying` 的回调会
    // 重新算一遍碟面配色，重复一次就是白掉一帧。
    if (this.viaIpc) {
      webContents.send('now:snapshot', payload);
      return;
    }
    webContents.executeJavaScript(`window.__ravenNowPlaying && window.__ravenNowPlaying(${JSON.stringify(payload)})`, true)
      .catch(() => undefined);
  }

  start(webContents) {
    this.target = webContents;
    const unavailable = { ...EMPTY, metadataError: 'unavailable' };
    if (IS_MAC) {
      if (!this.mac) this.mac = new (require('./now-playing-mac.cjs').MacBackend)();
      const ok = this.mac.start((payload) => this.handle(this.target, payload));
      if (!ok) this.handle(webContents, unavailable);
      return ok;
    }
    if (this.child) return true;
    const exe = exePath();
    if (!exe) { this.handle(webContents, unavailable); return false; }
    try {
      // `--parent <pid>` 让子进程自己也能判断父进程还在不在。
      // 光靠 stdin 断掉不够：万一句柄被别的子进程继承，管道就不会断，
      // 那个 exe 会一直转到用户注销。见 NowPlaying.cs 的 stdinClosed 注释。
      this.child = spawn(exe, ['--watch', '--parent', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      this.child = null;
      this.handle(webContents, unavailable);
      return false;
    }
    const child = this.child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (this.child === child) this.consume(chunk); });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const disconnected = () => {
      if (this.child !== child) return;
      this.child = null;
      this.buffer = '';
      this.handle(this.target, unavailable);
      this.retry = setTimeout(() => {
        this.retry = null;
        if (this.target && !this.target.isDestroyed()) this.start(this.target);
      }, 3000);
      this.retry.unref?.();
    };
    child.once('error', disconnected);
    child.once('exit', disconnected);
    return true;
  }

  /**
   * 把动作交给常驻的辅助程序，由它去操作外部播放器。
   * 不另起进程：每次起 SMTC 连接要几百毫秒，连按两下会明显迟滞。
   */
  send(action) {
    if (IS_MAC) return this.mac ? this.mac.send(action) : false;
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(action + '\n');
      return true;
    } catch {
      return false;
    }
  }

  consume(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let parsed;
      try { parsed = JSON.parse(line); } catch { continue; }
      this.handle(this.target, parsed);
    }
    // 万一有播放器吐了超长行，别让 buffer 无限涨
    if (this.buffer.length > 8 * 1024 * 1024) this.buffer = '';
  }

  stop() {
    clearTimeout(this.retry);
    this.retry = null;
    this.target = null;
    this.last = EMPTY;
    // macOS 的后端自己有进程要收，交回给它；下面那套 child/buffer 只有 Windows 用。
    if (this.mac) {
      try { this.mac.stop(); } catch { /* 已经退了 */ }
    }
    if (this.child) {
      const child = this.child;
      this.child = null;
      try { child.kill(); } catch { /* 已经退了 */ }
    }
    this.buffer = '';
  }
}

function attachNowPlaying() {
  const bridge = new NowPlayingBridge();

  /**
   * 页面通过 preload 发进来的动作。
   *
   * 有这条通道之后，下面那个 400ms 轮询就完全可以不跑了；但探针建的窗口
   * 没有 preload，仍然需要它。所以轮询留着，只是在页面明确用 IPC 说话之后
   * 就没什么可轮的了（outbox 会一直是空数组）。
   *
   * **只认主窗口**：子窗口（桌面放映窗、专注小窗）共用同一份 preload，
   * 也能发这条通道。让它们发进来会 `bridge.start()` 一个空窗口——外部播放器
   * 的 outbox 挂在那块全屏透明窗上，主窗口按什么都没反应。
   */
  ipcMain.on('now:action', (event, action) => {
    if (isSubWindow(event.sender)) return;
    void bridge.accept(event.sender, action);
  });

  // 页面没有 preload 时，只能靠主进程主动去取它的 outbox。
  // 400ms 一次，空数组时几乎不花钱；拿到就清空，避免重复执行。
  setInterval(async () => {
    // 已经走 IPC 的页面不必再轮询：它的 outbox 永远是空的，
    // 每 400ms 白跑一次 executeJavaScript（每次都要过一遍沙箱边界）。
    if (bridge.viaIpc) return;
    // 必须排除两个子窗口：它们也是 BrowserWindow，而且里面没有 outbox 这套变量。
    // 以前按 [0] 取，只有一个窗口时没事；有了小窗之后可能取到小窗，
    // 于是命令永远读不到，传输键看着像失灵。桌面放映窗是同一类，别漏第二个。
    const win = require('electron').BrowserWindow.getAllWindows()
      .find((item) => !item.isDestroyed() && !isSubWindow(item.webContents));
    if (!win || win.isDestroyed()) return;
    let actions;
    try {
      actions = await win.webContents.executeJavaScript(`(() => {
        const list = ${OUTBOX};
        if (!Array.isArray(list) || list.length === 0) return [];
        ${OUTBOX} = [];
        return list;
      })()`, true);
    } catch { return; }
    for (const action of actions || []) {
      if (action === 'start') bridge.start(win.webContents);
      else if (action === 'ping') bridge.replay(win.webContents);
      else if (action === 'stop') bridge.stop();
      else bridge.send(action);
    }
  }, 400).unref?.();

  return bridge;
}

module.exports = { attachNowPlaying, exePath };
