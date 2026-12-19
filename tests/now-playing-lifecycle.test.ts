import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseNowPlaying, type NowPlaying } from '../src/now-playing.ts';

const require = createRequire(import.meta.url);

class Helper extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
  stderr = { resume() {} };
  stdin = new EventEmitter();
  killed = false;
  kill() { this.killed = true; }

  track(title: string) {
    const payload = { app: 'Spotify.exe', bundleIdentifier: 'com.spotify.client', title, status: 'Playing', playing: true };
    this.stdout.emit('data', JSON.stringify(payload) + '\n');
  }
}

// 保留两端真实的快照解析、重试调度和 IPC 分派，用假进程代替系统播放器。
function connect(t: TestContext, platform: string) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const helpers: Helper[] = [];
  const ipcMain = new EventEmitter();
  const modules: Record<string, unknown> = {
    electron: { ipcMain },
    'node:child_process': { spawn() {
      const helper = new Helper();
      helpers.push(helper);
      return helper;
    } },
    'node:path': path.posix,
    'node:fs': { existsSync: () => true, constants: { X_OK: 1 }, accessSync() {}, statSync: () => ({ isFile: () => true }) },
    'node:os': { homedir: () => '/mock', release: () => '25.0.0' },
    './sub-window.cjs': require('../electron/sub-window.cjs'),
  };
  function load(name: string) {
    const module = { exports: {} as Record<string, () => { stop(): void }> };
    runInNewContext(readFileSync(new URL('../electron/' + name, import.meta.url), 'utf8'), {
      module, __dirname: '/mock/electron', setTimeout, clearTimeout, setInterval: () => 1,
      require: (id: string) => modules[id],
      process: { platform, arch: 'arm64', resourcesPath: '/mock/resources', pid: 1 },
    });
    return module.exports;
  }
  if (platform === 'darwin') modules['./now-playing-mac.cjs'] = load('now-playing-mac.cjs');
  const bridge = load('now-playing.cjs').attachNowPlaying();
  t.after(() => bridge.stop());
  const snapshots: NowPlaying[] = [];
  const sender = {
    getURL: () => 'file:///mock/index.html',
    isDestroyed: () => false,
    send(channel: string, raw: unknown) {
      assert.equal(channel, 'now:snapshot');
      snapshots.push(parseNowPlaying(raw));
    },
  };
  const action = (type: string) => ipcMain.emit('now:action', { sender }, type);
  return { action, helpers, snapshots, bridge };
}

for (const platform of ['win32', 'darwin']) {
  test(platform + ' 外部模式关后立即重开，ping 不回放旧歌，迟到的旧进程消息不干扰新歌', t => {
    const { action, helpers, snapshots } = connect(t, platform);
    action('start');
    action('start');
    assert.equal(helpers.length, 1);
    const old = helpers[0];
    old.track('上一首');
    old.stdout.emit('data', '{"title":');
    action('stop');
    assert.equal(old.killed, true);
    action('start');
    action('ping');
    assert.equal(snapshots.at(-1)?.title, '');
    helpers[1].track('新歌');
    old.track('迟到的旧歌');
    old.emit('exit');
    old.emit('error', new Error('late'));
    t.mock.timers.tick(6000);
    action('ping');
    assert.equal(helpers.length, 2);
    assert.deepEqual(snapshots.map(s => s.title), ['上一首', '', '新歌', '新歌']);
  });

  test(platform + ' 辅助程序退出清除旧快照，同首歌重连可再次显示，关窗取消下一次重试', t => {
    const { action, helpers, snapshots, bridge } = connect(t, platform);
    action('start');
    helpers[0].track('播放中');
    helpers[0].emit('error', new Error('disconnected'));
    helpers[0].emit('exit');
    assert.equal(snapshots.at(-1)?.metadataError, 'unavailable');
    assert.equal(snapshots.at(-1)?.playing, false);
    action('ping');
    assert.equal(snapshots.at(-1)?.title, '');
    t.mock.timers.tick(3100);
    assert.equal(helpers.length, 2);
    helpers[1].track('播放中');
    assert.equal(snapshots.at(-1)?.title, '播放中');
    assert.equal(snapshots.at(-1)?.metadataError, undefined);
    helpers[1].emit('exit');
    bridge.stop(); // 关窗时主进程主动清理，页面来不及主动发送 stop。
    t.mock.timers.tick(60000);
    assert.equal(helpers.length, 2);
  });
}
