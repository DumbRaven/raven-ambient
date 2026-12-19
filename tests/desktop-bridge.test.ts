import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { desktopItem, drainCommands, installStagePaint, type StageCommand, type StageSnapshot } from '../src/desktop-bridge.ts';

type Host = { __ravenDesktopQueue?: StageCommand[] };

test('取走攒下的动作，顺序不变', () => {
  const host: Host = { __ravenDesktopQueue: [{ type: 'stone' }, { type: 'next' }] };
  assert.deepEqual(drainCommands(host), [{ type: 'stone' }, { type: 'next' }]);
});

test('取走之后队列是空的，再取一次什么都没有', () => {
  const host: Host = { __ravenDesktopQueue: [{ type: 'prev' }] };
  drainCommands(host);
  assert.deepEqual(drainCommands(host), []);
});

test('一条动作都没有时返回空数组，不是 undefined', () => {
  assert.deepEqual(drainCommands({}), []);
});

test('取走的是原来的那一整条，不是拷一半', () => {
  // 这条守的是「换新数组而不是原地清空」：原地 splice 会把要返回的东西一起清掉。
  const host: Host = {};
  const queued: StageCommand[] = [{ type: 'next' }];
  host.__ravenDesktopQueue = queued;
  const taken = drainCommands(host);
  assert.deepEqual(taken, [{ type: 'next' }]);
  assert.notEqual(host.__ravenDesktopQueue, taken);
});

test('取走期间新压进来的动作留在新队列里', () => {
  const host: Host = { __ravenDesktopQueue: [{ type: 'next' }] };
  const taken = drainCommands(host);
  // 模拟主进程那边刚取完、用户又点了一下
  host.__ravenDesktopQueue = [...(host.__ravenDesktopQueue ?? []), { type: 'prev' }];
  assert.deepEqual(taken, [{ type: 'next' }]);
  assert.deepEqual(drainCommands(host), [{ type: 'prev' }]);
});

test('拖动后的图层表原样带过去', () => {
  const layers = [
    { id: 'clock' as const, spot: { x: 0.4, y: 0.2 }, scale: 1 },
    { id: 'title' as const, spot: { x: 0.4, y: 0.5 }, scale: 1.2 },
  ];
  const host: Host = { __ravenDesktopQueue: [{ type: 'layers', value: layers }] };
  const [command] = drainCommands(host);
  assert.equal(command.type, 'layers');
  assert.deepEqual('value' in command ? command.value : null, layers);
});

test('空相集也能把时间图层放到透明桌面，媒体版式仍按素材显示', () => {
  const empty = desktopItem({ item: null, template: 'desktop' });
  assert.equal(empty?.path, '');
  assert.equal(desktopItem({ item: null, template: 'collage' }), null);
  const image = { id: 'a', kind: 'image' as const, path: 'a.jpg', name: 'a', size: 1 };
  assert.equal(desktopItem({ item: image, template: 'photo' }), image);
});

// 跑实际的主进程模块，窗口只替代 Electron 的生命周期和 IPC 传输。
class TestWindow extends EventEmitter {
  page: Record<string, unknown> = {};
  webContents = Object.assign(new EventEmitter(), {
    isLoading: () => false,
    setWindowOpenHandler() {},
    send: (name: string, payload: unknown) => { this.webContents.emit(name, payload); },
    executeJavaScript: async (code: string) => runInNewContext(code, { window: this.page }),
  });
  getBounds() { return { width: 680, height: 980 }; }
  setMenuBarVisibility() {}
  isDestroyed() { return false; }
  async loadFile() { this.webContents.emit('did-start-loading'); }
  close() { this.emit('closed'); }
  destroy() { this.close(); }
}

function setup() {
  const host = new TestWindow();
  const ipcMain = new EventEmitter();
  const electron = {
    ipcMain, BrowserWindow: TestWindow,
    screen: { getDisplayMatching: () => ({ bounds: host.getBounds() }) },
  };
  const module = { exports: {} };
  runInNewContext(readFileSync(new URL('../electron/desktop-stage.cjs', import.meta.url), 'utf8'), {
    module, __dirname: 'electron',
    require: (name: string) => name === 'electron' ? electron : path,
    setInterval: () => 1, clearInterval() {},
  });
  const { attachDesktopStage } = module.exports as { attachDesktopStage: (host: TestWindow) => {
    win: TestWindow; show(): void; tick(): Promise<void>;
  } };
  const stage = attachDesktopStage(host);
  const publish = (data: object) => ipcMain.emit('stage:snapshot', { sender: host.webContents }, data);
  const ready = (win: TestWindow) => ipcMain.emit('stage:ready', { sender: win.webContents });
  return { host, stage, ipcMain, publish, ready };
}

test('先订阅再请求首帧，开窗前与加载期只取最新快照，关闭后重开能重画静态组件', t => {
  const { host, stage, publish, ready } = setup();
  const initial = { item: null, template: 'desktop', layers: [] };
  const latest = { ...initial, layers: [{ id: 'clock' }] };
  publish(initial);
  stage.show();
  const first = stage.win;
  publish(latest);
  const paints: StageSnapshot[] = [];
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { raven: {
    on(name: string, listener: (data: StageSnapshot) => void) {
      first.webContents.on(name, listener);
      return () => first.webContents.off(name, listener);
    },
    send(name: string) { assert.equal(name, 'stage:ready'); return ready(first); },
  } } });
  const unsubscribe = installStagePaint(data => paints.push(data));
  publish(latest);
  assert.deepEqual(paints, [latest]);
  unsubscribe();

  let closed = 0;
  host.webContents.on('stage:closed', () => closed++);
  first.close(); // 没有发生过任何桌面点击，也应该通知主窗口。
  assert.equal(closed, 1);
  stage.show();
  stage.win.webContents.on('stage:paint', data => paints.push(data));
  ready(first);
  assert.equal(paints.length, 1);
  ready(stage.win);
  assert.deepEqual(paints, [latest, latest]);
  stage.win.webContents.emit('did-start-loading');
  publish(initial);
  assert.equal(paints.length, 2);
  ready(stage.win);
  assert.deepEqual(paints, [latest, latest, initial]);
});

test('主窗口无 preload 时，桌面 IPC 仍能双向同步，直接关窗也能更新按钮', async () => {
  const { host, stage, ipcMain, ready } = setup();
  const actions: string[] = [];
  host.page.__ravenStageSnapshot = { template: 'desktop', item: null };
  host.page.__ravenStageCommand = (action: StageCommand) => actions.push(action.type);
  host.page.__ravenStageClosed = () => actions.push('closed');
  stage.show();
  stage.win.webContents.on('stage:paint', () => actions.push('paint'));
  ready(stage.win);
  await stage.tick();
  ipcMain.emit('stage:command', { sender: stage.win.webContents }, { type: 'next' });
  host.page.__ravenStageSnapshot = { template: 'photo' };
  await stage.tick();
  stage.win.close();
  assert.deepEqual(actions, ['paint', 'next', 'paint', 'closed']);
});

test('两端都没有 preload 时，桌面首帧监听迟到也能补画且不重复', async () => {
  const { host, stage } = setup();
  host.page.__ravenStageSnapshot = { item: null, template: 'desktop' };
  stage.show();
  await stage.tick();
  let paints = 0;
  stage.win.page.__ravenDesktopPaint = () => paints++;
  await stage.tick();
  await stage.tick();
  assert.equal(paints, 1);
});
