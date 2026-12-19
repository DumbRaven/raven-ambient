/**
 * 桌面放映窗：把放映台单独摆到桌面上的那个窗口。
 *
 * 为什么要独立窗口：主窗口最小化之后画面还得留在桌面上（同 focus-mini 的理由），
 * 而且这个窗口要全屏铺满、不进任务栏、不抢焦点——这些都是窗口级属性，
 * 主窗口里的一个浮层做不到。
 *
 * 为什么不是「真·壁纸层」（Folia 那条路）：那需要把窗口 SetParent 到 WorkerW，
 * 之后窗口在图标层**底下**，物理上收不到鼠标，得再用 Raw Input 旁路抓事件、
 * 换算坐标、sendInputEvent 注入回去（几千行，还要管多屏 / DPI / 全屏）。
 * 用户要的是「能看能点」，所以走这一版：一个普通但退到后面去的窗口。
 *
 * 主窗口通过 IPC 推快照，桌面窗订阅就绪后由主进程补发最新一份。
 * 两个窗口的 preload 能力彼此独立，探针只给其中一边装 preload 也能工作。
 */
const { BrowserWindow, screen, ipcMain } = require('electron');
const path = require('node:path');

/** 任一端缺少 preload 时的兼容轮询间隔。 */
const POLL = 200;

/**
 * 这个窗口要不要拿焦点。
 *
 * 不分平台的写法是 `focusable: false`，但那会连带**收不到鼠标事件**
 * （Windows 上不可聚焦的窗口照样能点，这一步没问题；问题在于
 * `alwaysOnTop: false` 的普通窗口一旦被别的窗口盖住就点不到了）。
 * 所以策略是：窗口正常可点，但不主动抢焦点（showInactive）。
 */
class DesktopStage {
  constructor() {
    /** @type {BrowserWindow | null} */
    this.win = null;
    /** @type {BrowserWindow | null} 主窗口 */
    this.host = null;
    this.timer = undefined;
    /** 上一份推过去的快照，用来跳过没变化的重绘。 */
    this.lastPushed = '';
    /** 主窗口通过 IPC 发来的最后一份。桌面窗收回期间仍然要更新。 */
    this.snapshot = null;
    this.desktopReady = false;
  }

  attach(host) {
    this.host = host;
  }

  /** 主窗口说「放到桌面」，就把窗口开出来；已经开着就重新摆一次。 */
  show() {
    if (this.win && !this.win.isDestroyed()) {
      this.place();
      if (!this.win.isVisible()) this.win.showInactive();
      return;
    }
    this.create();
  }

  hide() {
    if (this.win && !this.win.isDestroyed()) this.win.close();
  }

  get open() {
    return !!this.win && !this.win.isDestroyed();
  }

  /**
   * 铺满主窗口所在的那一块屏。
   *
   * 用主窗口所在屏而不是主屏：用户把窗口拖到副屏上再点「放到桌面」，
   * 画面应该出现在他正看着的那块屏幕上。
   */
  place() {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const host = this.host;
    const bounds = host && !host.isDestroyed() ? host.getBounds() : null;
    const display = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay();
    // 用 bounds 而不是 workArea：这是一块画面，不是工作区里的一个窗口，
    // 任务栏压在上面是可以接受的（真的铺满才有「桌面上的画」的感觉）。
    win.setBounds(display.bounds);
  }

  create() {
    const host = this.host;
    const bounds = host && !host.isDestroyed() ? host.getBounds() : null;
    const display = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay();

    this.win = new BrowserWindow({
      ...display.bounds,
      frame: false,
      // 不进任务栏、不抢焦点：这是一块背景画面，不是一个要用户去切换的应用。
      skipTaskbar: true,
      // 不做 alwaysOnTop：它的定位是「桌面上的画」，压在别的窗口上面会挡事。
      // Electron 没有「压到最底层」的 API（那是 SetWindowPos(HWND_BOTTOM)），
      // 所以它就是一个普通窗口，被别的窗口盖住是正常行为。
      // 用户想看的时候最小化别的窗口就行，或者再点一次「放到桌面」把它提到前面。
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: false,
      // 透明：用户要的是「桌面上的场景壁纸从这块透上来」，所以窗口本身不能有底。
      // 这也意味着 backgroundColor 必须是全透明色，写 '#000000' 会让整块变黑。
      transparent: true,
      backgroundColor: '#00000000',
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 和主窗口一样：这块画面不在前台时也要继续播，
        // 否则切到别的程序上画面就冻住了，那就不叫「桌面上的画」了。
        backgroundThrottling: false,
        // 桌面窗是另一个渲染进程，靠 preload 收放映快照、发点击，
        // 不必等主进程每 200ms 来取一次。
        preload: path.join(__dirname, 'preload.cjs'),
      },
    });

    const win = this.win;
    win.setMenuBarVisibility(false);
    // 和主窗口一致的两道拦截。这两个子窗口加载的也是本地文件、
    // 也没有任何外部链接，但「现在没有入口」和「以后有人加一个」是两回事：
    // 主窗口早就拦了，这里漏着只是当初没想到（三个窗口建在不同文件里）。
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('did-start-loading', () => {
      if (win !== this.win) return;
      this.desktopReady = false;
      this.lastPushed = '';
      this.start();
    });
    // showInactive：亮出来但不抢焦点。用户点「放到桌面」之后焦点还在主窗口上，
    // 接着还能在主窗口里继续操作。
    win.once('ready-to-show', () => {
      if (win === this.win && !win.isDestroyed()) win.showInactive();
    });
    win.on('closed', () => {
      if (win !== this.win) return;
      this.win = null;
      this.desktopReady = false;
      this.lastPushed = '';
      // 窗口没了就把轮询停掉。tick 本身会早退，但那样定时器还会每 200ms
      // 醒一次空转——用户关掉桌面画面之后，这台机器不该再为它费电。
      // 下次 show() 会走 create()，那里的 start() 会把定时器重新装上。
      this.stop();
      // 关窗前可能没有点过桌面上的任何组件，送达方式只取决于主窗口。
      if (!this.host || this.host.isDestroyed()) return;
      if (this.snapshot) this.host.webContents.send('stage:closed');
      else void this.toHost('window.__ravenStageClosed && window.__ravenStageClosed()');
    });
    win.loadFile(path.join(__dirname, '../dist/desktop.html')).catch(() => {
      if (win === this.win && !win.isDestroyed()) win.close();
    });
    this.start();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, POLL);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 在主窗口里执行一段脚本，出错吞掉——窗口可能正在关。 */
  async toHost(code) {
    const host = this.host;
    if (!host || host.isDestroyed() || host.webContents.isLoading()) return undefined;
    try {
      return await host.webContents.executeJavaScript(code);
    } catch {
      return undefined;
    }
  }

  /** 开窗与加载中都只保留最后一份，避免静态时钟等到下次改动才出现。 */
  acceptSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    this.snapshot = snapshot;
    if (this.desktopReady) this.paint(snapshot);
  }

  ready() {
    this.desktopReady = true;
    this.lastPushed = '';
    if (this.snapshot) this.paint(this.snapshot);
  }

  paint(snapshot) {
    if (!this.open) return;
    if (this.snapshot) this.stop(); // 两端都走 IPC，停止兼容轮询。
    const stamp = JSON.stringify(snapshot);
    if (stamp === this.lastPushed) return;
    this.win.webContents.send('stage:paint', snapshot);
    this.lastPushed = stamp;
  }

  async tick() {
    const host = this.host;
    const win = this.win;
    if (!host || host.isDestroyed()) return;
    if (!win || win.isDestroyed() || win.webContents.isLoading()) return;

    try {
      if (!this.desktopReady) {
        const actions = await win.webContents.executeJavaScript('window.__ravenDesktopDrain ? window.__ravenDesktopDrain() : []');
        for (const action of Array.isArray(actions) ? actions : []) {
          if (win !== this.win || host !== this.host) return;
          await this.acceptCommand(action);
        }
      }
      const snapshot = this.snapshot ?? await this.toHost('window.__ravenStageSnapshot || null');
      if (!snapshot || win !== this.win || host !== this.host) return;
      if (this.desktopReady) return this.paint(snapshot);
      const stamp = JSON.stringify(snapshot);
      if (stamp === this.lastPushed) return;
      // 老页面也可能刚加载好，还没注册回调。真正送达后再去重。
      const painted = await win.webContents.executeJavaScript(
        'window.__ravenDesktopPaint && (window.__ravenDesktopPaint(' + stamp + '), true)',
      );
      if (painted && win === this.win && !this.desktopReady) this.lastPushed = stamp;
    } catch { /* 窗口正在加载或关闭，下一轮再试 */ }
  }

  /**
   * 桌面窗通过 preload 发来的动作，立刻转给主窗口。
   *
   * 不等下一轮 tick：一次点击要走 200ms 轮询才能到主窗口，用户
   * 会觉得切歌键「按下去慢半拍」。
   */
  acceptCommand(command) {
    const host = this.host;
    if (!host || host.isDestroyed()) return;
    if (!this.snapshot) {
      return this.toHost('window.__ravenStageCommand && window.__ravenStageCommand(' + JSON.stringify(command) + ')');
    }
    // 用 `stage:press` 而不是桌面窗发来的那个 `stage:command`：
    // preload 的收发两份白名单互不相交，主窗口要收这条就必须换一个名字，
    // 否则会被白名单拦掉（见 preload.cjs 里 RECEIVE 上方的 ⚠）。
    host.webContents.send('stage:press', command);
  }

  // 刷新主页面后仍是同一扇主窗。旧页面的快照和子窗不能留给新页面。
  reset() {
    this.stop();
    this.snapshot = null;
    this.desktopReady = false;
    this.lastPushed = '';
    const win = this.win;
    this.win = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  destroy() {
    this.host = null;
    this.reset();
  }
}

const stage = new DesktopStage();

/**
 * 桌面窗发来的动作。
 *
 * 只认桌面窗本人发的：主窗口也在同一个通道名上听（它收的是 stage:paint，
 * 不在这条上发），但将来要是有第三处往这条通道说话，不该被当成桌面窗的点击。
 *
 * ⚠ 这个监听**必须在模块级只注册一次**，不能放进 attachDesktopStage 里。
 * 那个函数每次 createWindow() 都会调一遍，而主窗口是可以销毁后重建的
 * （second-instance 的 !mainWindow 分支、macOS 的 activate）——放进去就会让
 * 同一条通道挂上两个监听器，一次切歌跳两首、一次暂停被 toggle 两下。
 * 它操作的是模块级单例 `stage`，本来也不依赖是哪个窗口触发的注册。
 */
// 纯 node 下（tests/media-scan.test.ts 为了测扫描函数直接 require 了 media.cjs，
// 而 media.cjs 又 require 了这里）`require('electron')` 拿到的是这个包的路径字符串，
// ipcMain 是 undefined。真正的做法只有一种：注册留在模块级、在没有 electron 时跳过。
// 绝不能为了绕过它把注册塞回 attachDesktopStage —— 那正是下面注释在防的重复注册。
if (ipcMain) {
  ipcMain.on('stage:ready', event => {
    if (stage.open && event.sender === stage.win.webContents) stage.ready();
  });

  ipcMain.on('stage:command', (event, command) => {
    const win = stage.win;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    if (!command || typeof command !== 'object') return;
    stage.acceptCommand(command);
  });

  ipcMain.on('stage:snapshot', (event, snapshot) => {
    const host = stage.host;
    if (!host || host.isDestroyed() || event.sender !== host.webContents) return;
    stage.acceptSnapshot(snapshot);
  });
}

function attachDesktopStage(host) {
  stage.attach(host);
  // 这个监听是窗口级的（只对当前这个主窗口有意义），所以留在函数里。
  host.on('closed', () => { if (host === stage.host) stage.destroy(); });
  return stage;
}

module.exports = { attachDesktopStage, desktopStage: stage, DESKTOP_POLL: POLL };
