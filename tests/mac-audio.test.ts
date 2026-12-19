import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const spotify = 'com.spotify.client';
const music = 'com.apple.Music';
const app = (bundleIdentifier: string, processId: number) => ({ processId, bundleIdentifier });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

// 使用实际 CJS 后端，替换操作系统和定时器，Windows CI 也能覆盖 Mac 的握手和重连。
function loadBackend(name: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as Record<string, any> };
  const source = readFileSync(new URL('../electron/' + name + '.cjs', import.meta.url), 'utf8');
  runInNewContext(source, {
    module,
    require: (key: string) => {
      if (key === 'node:path') return path.posix;
      if (key === 'node:os') return { release: () => '24.5', homedir: () => '/Users/mock' };
      if (key in mocks) return mocks[key];
      throw new Error('unexpected require: ' + key);
    },
    AbortController, ...globals,
  });
  return module.exports;
}

function scenario() {
  let now = 5000;
  let tick: (() => void) | null;
  let change: (ids: string[]) => void;
  const powerMonitor = new EventEmitter();
  const os = {
    apps: [app(music, 11), app(spotify, 22)] as unknown,
    dead: new Set<number>(),
    permission: 'granted',
    startOK: true as boolean | Promise<boolean>,
    closed: false,
    active: null as null | EventEmitter,
  };
  const starts: number[] = [];
  const levels: number[] = [];
  const states: { reason: string; app: string; others: string[] }[] = [];
  const volumes: string[] = [];
  class AudioCapture extends EventEmitter {
    getAudioApps() { return os.apps; }
    async startCapture(hit: ReturnType<typeof app>) {
      starts.push(hit.processId);
      const started = await os.startOK;
      if (started) os.active = this;
      return started;
    }
    stopCapture() { if (os.active === this) os.active = null; }
    dispose() {}
  }
  const sender = {
    isDestroyed: () => os.closed,
    send(channel: string, data: any) {
      if (channel === 'line:state') states.push(data);
      else levels.push(data);
    },
  };
  const module = loadBackend('system-audio-sck', {
    electron: { powerMonitor, systemPreferences: { getMediaAccessStatus: () => os.permission } },
    'screencapturekit-audio-capture': { AudioCapture },
    './mac-audio.cjs': {
      watchOutputs: (cb: typeof change) => { change = cb; return () => {}; },
      appVolume: (id: string, value?: number) => { volumes.push(id); return value ?? 66; },
    },
  }, {
    process: { platform: 'darwin', pid: 123, kill(pid: number) { if (os.dead.has(pid)) throw new Error('dead'); } },
    Date: { now: () => now },
    setInterval: (fn: () => void) => { tick = fn; return 1; },
    clearInterval: () => { tick = null; },
  });
  const bridge = module.attachSystemAudio({ isMainWindow: () => true });
  return {
    bridge, sender, os, starts, states, levels, volumes, powerMonitor,
    output: (ids: string[]) => change(ids),
    advance: async (ms: number) => { now += ms; tick?.(); await settle(); },
  };
}

test('Mac 无媒体会话时跟随唯一活跃播放器，两个输出冲突时先归零等待', async () => {
  const { bridge, sender, os, starts, states, levels, output } = scenario();
  bridge.watch(sender, '');
  await settle();
  assert.equal(states.at(-1)?.reason, 'idle');
  output([music, spotify]);
  assert.deepEqual([...states.at(-1)!.others], [music, spotify]);
  assert.equal(starts.length, 0);
  output(['studio.dumbraven.ambient.bold', spotify, 'com.spotify.client.helper']);
  await settle();
  assert.deepEqual(starts, [22]);
  assert.equal(states.at(-1)?.app, spotify);
  os.active?.emit('audio', { rms: 0.42 });
  output([music, spotify]);
  await settle();
  assert.equal(states.at(-1)?.reason, 'idle');
  assert.deepEqual(levels, [0.42, 0]);
  bridge.watch(sender, music);
  await settle();
  output([music, spotify]);
  assert.deepEqual([...states.at(-1)!.others], [spotify]);
  bridge.stop();
});

test('Mac 旧播放器重启换 PID 后清零并自动重连，关窗停止抓取', async () => {
  const { bridge, sender, os, starts, levels, advance } = scenario();
  bridge.watch(sender, music);
  await settle();
  os.active?.emit('audio', { rms: 0.25 });
  os.dead.add(11);
  os.apps = [app(music, 13)];
  await advance(3100);
  assert.deepEqual(levels, [0.25, 0]);
  assert.deepEqual(starts, [11, 13]);
  os.active?.emit('audio', { rms: 0.23 });
  await advance(1510);
  assert.deepEqual(levels, [0.25, 0, 0.23, 0]);
  os.closed = true;
  await advance(300);
  assert.equal(os.active, null);
});

test('Mac 输出持续活跃满 12 秒却没有样本才重试一次，新样本到达后重新允许恢复', async () => {
  const { bridge, sender, os, starts, output, advance } = scenario();
  bridge.watch(sender, music);
  await settle();
  await advance(60000);
  assert.deepEqual(starts, [11], '单纯的静音不会触发重新抓取');
  output([music]);
  await advance(11999);
  assert.deepEqual(starts, [11]);
  await advance(1);
  assert.deepEqual(starts, [11, 11]);
  await advance(60000);
  assert.deepEqual(starts, [11, 11], '播放器保持无声时不能轮流重建');
  os.active?.emit('audio', { rms: 0.5 });
  await advance(12000);
  assert.deepEqual(starts, [11, 11, 11]);
  bridge.stop();
});

test('Mac 唤醒即丢弃睡前电平并重连，换播放器与关闭时不残留唤醒监听', async () => {
  const { bridge, sender, os, starts, states, levels, powerMonitor } = scenario();
  bridge.watch(sender, spotify);
  await settle();
  bridge.watch(sender, music);
  await settle();
  const old = os.active!;
  old.emit('audio', { rms: 0.41 });
  assert.equal(powerMonitor.listenerCount('resume'), 1);
  powerMonitor.emit('resume');
  assert.equal(states.at(-1)?.reason, 'idle');
  assert.deepEqual(levels, [0.41, 0]);
  await settle();
  assert.deepEqual(starts, [22, 11, 11]);
  assert.equal(states.at(-1)?.reason, 'live');
  old.emit('audio', { rms: 0.8 });
  os.active?.emit('audio', { rms: 0.23 });
  assert.deepEqual(levels, [0.41, 0, 0.23]);
  bridge.stop();
  assert.equal(powerMonitor.listenerCount('resume'), 0);
});

test('Mac 换目标时旧异步查询晚到，不能重启旧 PID 或调节旧播放器音量', async () => {
  const { bridge, sender, os, starts, volumes } = scenario();
  const pending = Promise.withResolvers<unknown>();
  os.apps = pending.promise;
  bridge.watch(sender, music);
  os.apps = [app(spotify, 22)];
  bridge.watch(sender, spotify);
  await settle();
  pending.resolve([app(music, 11)]);
  await settle();
  assert.deepEqual(starts, [22]);
  assert.equal(await bridge.volume(music, 15), null);
  assert.equal(await bridge.volume(spotify), 66);
  assert.equal(await bridge.volume(spotify, 0), 0);
  bridge.stop();
  assert.equal(await bridge.volume(spotify, 100), null);
  assert.deepEqual(volumes, [spotify, spotify]);

  const starting = Promise.withResolvers<boolean>();
  os.startOK = starting.promise;
  os.apps = [app(music, 11)];
  bridge.watch(sender, music);
  await settle();
  assert.equal(starts.at(-1), 11);
  bridge.stop();
  starting.resolve(true);
  await settle();
  assert.equal(os.active, null);
});

test('Mac 系统已授权时空列表只待命，启动失败明确报错并重试，拒绝授权时停止', async () => {
  const { bridge, sender, os, states, advance } = scenario();
  os.apps = [];
  bridge.watch(sender, music);
  await settle();
  assert.equal(states.at(-1)?.reason, 'idle');
  os.apps = [app(music, 11)];
  os.startOK = false;
  await advance(3200);
  assert.equal(states.at(-1)?.reason, 'error');
  os.startOK = true;
  await advance(3200);
  assert.equal(states.at(-1)?.reason, 'live');
  os.permission = 'denied';
  os.active?.emit('error', new Error('denied'));
  assert.equal(states.at(-1)?.reason, 'denied');
  await advance(3200);
  assert.equal(os.active, null);
});

test('Mac 内置识别工具异常后清空旧快照并改用用户安装，旧进程退出不影响新会话', () => {
  const processes: { path: string; child: EventEmitter; stdout: EventEmitter }[] = [];
  const pending: (() => void)[] = [];
  const { MacBackend } = loadBackend('now-playing-mac', {
    'node:fs': {
      constants: { X_OK: 1 }, accessSync() {},
      statSync: (file: string) => ({ isFile: () => file.startsWith('/App/') || file.startsWith('/opt/homebrew/') }),
    },
    'node:child_process': {
      spawn(file: string) {
        const stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
        const child = Object.assign(new EventEmitter(), { stdout, kill() {} });
        processes.push({ path: file, child, stdout });
        return child;
      },
    },
  }, {
    process: { arch: 'arm64', resourcesPath: '/App/Resources' },
    setTimeout: (fn: () => void) => { pending.push(fn); return 1; },
    clearTimeout: () => { pending.length = 0; },
  });
  const backend = new MacBackend();
  const snapshots: { title: string; metadataError?: string }[] = [];
  const receive = (data: { title: string }) => snapshots.push(data);
  backend.start(receive);
  assert.equal(processes[0].path, '/App/Resources/media-control/bin/media-control');
  processes[0].stdout.emit('data', '{"title":"First"}\n');
  processes[0].child.emit('error', new Error('stopped'));
  assert.equal(snapshots.at(-1)?.title, '');
  assert.equal(snapshots.at(-1)?.metadataError, 'unavailable');
  pending.shift()!();
  assert.equal(processes[1].path, '/opt/homebrew/bin/media-control');
  processes[0].child.emit('exit');
  processes[0].stdout.emit('data', '{"title":"Stale"}\n');
  assert.equal(backend.child, processes[1].child);
  assert.equal(snapshots.length, 2);
  backend.stop();
  backend.start(receive);
  processes[1].child.emit('exit');
  assert.equal(backend.child, processes[2].child);
  processes[2].child.emit('exit');
  backend.stop();
  assert.equal(pending.length, 0);
});

test('Mac 把音量请求限定到 Music 和 Spotify 的应用音量，其他应用及无效数值不会启动脚本', async () => {
  const commands: string[] = [];
  const { appVolume } = loadBackend('mac-audio', {
    'node:fs': {}, 'node:readline': {},
    'node:child_process': {
      execFile(file: string, argv: string[], _options: unknown, callback: (error: null, text: string) => void) {
        assert.equal(file, '/usr/bin/osascript');
        commands.push(argv.join(' '));
        callback(null, '70\n');
      },
    },
  });
  assert.equal(await appVolume('com.google.Chrome', 50), null);
  assert.equal(await appVolume(music, 101), null);
  assert.equal(await appVolume(spotify, '0'), null);
  assert.equal(await appVolume(music), 70);
  assert.equal(await appVolume(spotify, 70), 70);
  assert.equal(commands.length, 2);
  assert.match(commands[0], /tell application id "com.apple.Music"/);
  assert.doesNotMatch(commands[0], /set sound volume/);
  assert.match(commands[1], /set sound volume to 70/);
});
