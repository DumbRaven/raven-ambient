import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import path from 'node:path';

async function boot(locked: boolean, platform = 'win32') {
  const calls: string[] = [];
  const windows: BrowserWindow[] = [];
  const ipcMain = new EventEmitter();
  const app = Object.assign(new EventEmitter(), {
    setPath: () => calls.push('isolated-path'),
    requestSingleInstanceLock() { calls.push('lock'); return locked; },
    quit: () => calls.push('quit'),
    whenReady() { calls.push('ready'); return Promise.resolve(); },
  });
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
    constructor() {
      super();
      windows.push(this);
      calls.push('window');
    }
    isDestroyed() { return false; }
    isVisible() { return true; }
    isMinimized() { return true; }
    restore() { calls.push('restore'); }
    show() { calls.push('show'); }
    focus() { calls.push('focus'); }
    loadFile() {}
  }
  let nextBlocker = 0;
  const powerSaveBlocker = {
    start(kind: string) { calls.push(kind); return nextBlocker++; },
    stop(id: number) { calls.push('release-' + id); },
  };
  const modules: Record<string, unknown> = {
    electron: {
      app, BrowserWindow, ipcMain, powerSaveBlocker,
      screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1000, height: 1000 } }) },
      session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
    },
    'node:path': path,
    'node:fs': { existsSync: () => false },
    './now-playing.cjs': { attachNowPlaying: () => ({ stop: () => calls.push('stop-metadata') }) },
    './focus-mini.cjs': { attachFocusMini() {} },
    './desktop-stage.cjs': { attachDesktopStage: () => ({ reset: () => calls.push('reset-stage') }) },
    './media.cjs': { registerMediaScheme() {}, attachMedia() {} },
    './update.cjs': { attachUpdate() {} },
    './audio-tap.cjs': { attachAudioTap: () => ({ stop: () => calls.push('stop-tap') }) },
    './system-audio.cjs': { attachSystemAudio: () => ({
      watch: () => calls.push('watch'),
      stop: () => calls.push('stop-level'),
    }) },
  };
  runInNewContext(readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8'), {
    require: (id: string) => modules[id],
    process: { env: { RAVEN_DATA_DIR: 'mock-only' }, platform, resourcesPath: 'mock-only' },
    __dirname: 'electron', setTimeout: () => 0,
  });
  await Promise.resolve();
  return { app, calls, windows, ipcMain };
}

test('第二个实例在加载窗口和存储之前退出', async () => {
  const { calls } = await boot(false);
  assert.deepEqual(calls, ['isolated-path', 'lock', 'quit']);
});
test('首实例收到重复启动时还原并聚焦已有窗口', async () => {
  const { app, calls } = await boot(true);
  app.emit('second-instance');
  assert.equal(calls.filter(c => c === 'window').length, 1);
  assert.deepEqual(calls.slice(-3), ['restore', 'show', 'focus']);
});

test('主窗口已经关了，再启动要把主窗口建回来', async () => {
  // 回归测试：原来靠「可见且不是 alwaysOnTop」猜主窗口。但壁纸窗和专注小窗
  // 都不做 alwaysOnTop，猜中的可能是它们——用户点任务栏图标，冒出来的是壁纸窗。
  // 更糟的是只剩壁纸窗时 `show()` 会把它从桌面翻到前台。
  const { app, calls, windows } = await boot(true);
  app.emit('second-instance');
  const before = calls.filter(c => c === 'window').length;

  // 主窗口关掉（win.on('closed') 会把 mainWindow 置空）
  windows[0].emit('closed');
  calls.length = 0;
  app.emit('second-instance');

  assert.equal(calls.filter(c => c === 'window').length, 1, '要重建主窗口');
  assert.equal(calls.includes('show'), false, '不该去 show 别人的窗口');
  assert.ok(before >= 1);
});

test('macOS 播放时点红点，页面来不及清理也能释放全部资源，点 Dock 可重新播放', async () => {
  const { app, windows, ipcMain, calls } = await boot(true, 'darwin');
  const original = windows[0];
  const first = { sender: original.webContents };
  ipcMain.emit('power:hold', first, true);
  ipcMain.emit('power:hold', first, true);
  ipcMain.emit('line:watch', first, 'com.apple.music');
  assert.equal(calls.filter(call => call === 'prevent-app-suspension').length, 1);

  // 无 React 卸载回调，也没有 will-quit。仅 Electron 自己报告页面销毁与窗口关闭。
  original.webContents.emit('destroyed');
  original.emit('closed');
  app.emit('window-all-closed');
  assert.equal(calls.includes('quit'), false);
  for (const resource of ['stop-level', 'stop-tap', 'stop-metadata']) assert.ok(calls.includes(resource), resource);
  assert.deepEqual(calls.filter(call => call.startsWith('release-')), ['release-0']);

  app.emit('activate');
  app.emit('activate');
  assert.equal(windows.length, 2);
  const second = { sender: windows[1].webContents };
  calls.length = 0;
  ipcMain.emit('power:hold', second, true);
  ipcMain.emit('line:watch', second, 'com.spotify.client');
  // 老页面迟到的销毁和停止通知不能关掉新窗口正在播放的声音。
  original.webContents.emit('render-process-gone');
  ipcMain.emit('power:hold', first, false);
  ipcMain.emit('line:stop', first);
  assert.deepEqual(calls, ['prevent-app-suspension', 'watch']);
  windows[1].emit('closed');
  assert.ok(calls.includes('release-1'));
  assert.ok(calls.includes('stop-level'));
});

test('页面刷新、进程崩溃与应用退出都解除防睡眠，页内跳转和子框架导航不打断播放', async () => {
  const { app, windows, ipcMain, calls } = await boot(true, 'darwin');
  const sender = windows[0].webContents;
  calls.length = 0;
  ipcMain.emit('power:hold', { sender }, true);
  sender.emit('did-start-navigation', { isSameDocument: true, isMainFrame: true });
  sender.emit('did-start-navigation', { isSameDocument: false, isMainFrame: false });
  assert.deepEqual(calls, ['prevent-app-suspension']);
  sender.emit('did-start-navigation', { isSameDocument: false, isMainFrame: true });
  assert.ok(calls.includes('reset-stage'));
  ipcMain.emit('power:hold', { sender }, true);
  sender.emit('render-process-gone');
  ipcMain.emit('power:hold', { sender }, true);
  app.emit('will-quit');
  assert.deepEqual(calls.filter(call => call.startsWith('release-')), ['release-0', 'release-1', 'release-2']);
});
