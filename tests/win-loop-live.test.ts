import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../electron/system-audio-win.cjs', import.meta.url), 'utf8');
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const player = 'Spotify.exe';
const processList = '"Spotify.exe","500"\n"QQMusic.exe","600"';
const sample = Buffer.from([0, 32]); // 满幅的 1/4

class FakeCapture extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { end() {} };
  killed = false;
  kill() { this.killed = true; }
}

function setup(t: TestContext, build = 26100) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 10000 });
  const captures: FakeCapture[] = [];
  const requests: Array<(error: Error | null, stdout: string) => void> = [];
  const volumes: string[][] = [];
  const levels: number[] = [];
  const states: string[] = [];
  const apps: string[] = [];
  const mixer = { percent: 80, alive: true };
  const sender = {
    send(channel: string, payload: number | { ok: boolean; reason: string }) {
      if (channel === 'line:level') levels.push(payload as number);
      else {
        const state = payload as { ok: boolean; reason: string; app: string };
        apps.push(state.app);
        const valid = state.ok === ['live', 'idle'].includes(state.reason);
        states.push(valid ? state.reason : 'invalid');
      }
    },
  };
  const childProcess = {
    execFile(file: string, args: string[], options: object, callback: typeof requests[number]) {
      if (file === 'tasklist') requests.push(callback);
      else {
        volumes.push(args);
        queueMicrotask(() => {
          if (args.length === 4) mixer.percent = Number(args[3]);
          callback(null, String(mixer.percent));
        });
      }
      return { kill() {} };
    },
    spawn() {
      const capture = new FakeCapture();
      captures.push(capture);
      return capture;
    },
  };
  const module = { exports: {} as { attachSystemAudio: (options: object) => {
    watch: (sender: object, app: string) => boolean;
    volume: (app: string, value?: number) => Promise<number | null>;
    stop: () => void;
  } } };
  runInNewContext(source, {
    module, __dirname: '.', AbortController, Buffer, Date, setInterval, clearInterval, setTimeout, clearTimeout,
    process: { platform: 'win32', kill: () => { if (!mixer.alive) throw new Error('gone'); } },
    require(id: string) {
      if (id === 'node:child_process') return childProcess;
      if (id === 'node:os') return { release: () => '10.0.' + build };
      return require(id);
    },
  });
  const tracker = module.exports.attachSystemAudio({ isMainWindow: (s: object) => s === sender });
  t.after(() => tracker.stop());
  async function attach() {
    tracker.watch(sender, player);
    requests.shift()!(null, processList);
    await settle();
    const child = captures.at(-1)!;
    child.emit('spawn');
    child.stdout.emit('data', sample);
    await settle();
    return child;
  }
  return { tracker, sender, levels, states, apps, requests, captures, volumes, mixer, attach };
}

test('Windows 切到未能匹配的播放器立即归零，旧的电平和退出回调都作废', async t => {
  const { tracker, sender, levels, states, requests, attach } = setup(t);
  const old = await attach();
  assert.equal(levels.at(-1), 0.25);
  tracker.watch(sender, 'QQMusic.exe');
  assert.equal(levels.at(-1), 0);
  assert.ok(old.killed);
  requests.shift()!(null, '"Spotify.exe","500"');
  await settle();
  t.mock.timers.tick(500);
  old.stdout.emit('data', sample);
  old.emit('exit');
  old.emit('error', new Error('late'));
  assert.equal(levels.at(-1), 0);
  assert.equal(states.at(-1), 'idle');
  tracker.watch(sender, '');
  t.mock.timers.tick(12000);
  assert.equal(requests.length, 0);
  assert.equal(levels.at(-1), 0);
});

test('Windows 快速切换 A → B → A，迟到的进程表不能重复启动，断开后不能自动重连', async t => {
  const { tracker, sender, requests, captures, states } = setup(t);
  for (const app of [player, 'QQMusic.exe', player, player]) tracker.watch(sender, app);
  assert.equal(requests.length, 3);
  requests.pop()!(null, processList);
  for (const done of requests.splice(0)) done(null, processList);
  await settle();
  assert.equal(captures.length, 1);
  captures[0].emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  assert.deepEqual(states, ['missing']);
  tracker.watch(sender, player);
  tracker.stop();
  requests.shift()!(null, processList);
  await settle();
  assert.equal(captures.length, 1);
});

test('Windows 静音和目标退出恢复环境音，同名播放器重启时改抓新进程', async t => {
  const { tracker, mixer, levels, states, requests, captures, attach } = setup(t);
  const old = await attach();
  t.mock.timers.tick(1750);
  assert.equal(levels.at(-1), 0);
  old.stdout.emit('data', sample);
  assert.equal(levels.at(-1), 0.25);
  mixer.alive = false;
  t.mock.timers.tick(1250);
  assert.equal(levels.at(-1), 0);
  assert.equal(states.at(-1), 'idle');
  assert.equal(await tracker.volume(player, 50), null);
  requests.shift()!(null, '"Spotify.exe","501"');
  await settle();
  assert.equal(captures.length, 2);
  captures[1].stdout.emit('data', sample);
  assert.equal(levels.at(-1), 0.25);
});

test('Windows 回环失败可重连，子进程启动成功也要等 PCM 才能报 live', async t => {
  const { tracker, sender, states, requests, captures, levels } = setup(t);
  tracker.watch(sender, player);
  requests.shift()!(new Error('timeout'), '');
  await settle();
  assert.equal(states.at(-1), 'error');
  t.mock.timers.tick(3000);
  requests.shift()!(null, processList);
  await settle();
  captures[0].emit('spawn');
  assert.equal(states.at(-1), 'idle');
  captures[0].stdout.emit('data', sample);
  assert.equal(states.at(-1), 'live');
  captures[0].emit('exit');
  assert.equal(states.at(-1), 'error');
  assert.equal(levels.at(-1), 0);
});

test('Windows 旧系统启动失败能明确报告 unsupported', async t => {
  const { tracker, sender, states, requests, captures } = setup(t, 19045);
  tracker.watch(sender, player);
  requests.shift()!(null, processList);
  await settle();
  captures[0].stderr.emit('data', Buffer.from('capture unavailable'));
  captures[0].emit('exit');
  assert.equal(states.at(-1), 'unsupported');
  t.mock.timers.tick(6000);
  assert.equal(requests.length, 0);
});

test('Windows 音量只调当前播放器，连续写合并，调到零后从系统调回可恢复电平', async t => {
  const { tracker, sender, mixer, volumes, levels, attach } = setup(t);
  const child = await attach();
  assert.equal(await tracker.volume(player), 80);
  assert.equal(await tracker.volume('QQMusic.exe', 22), null);
  assert.equal(await tracker.volume(player, NaN), null);
  assert.equal(await tracker.volume(player, 101), null);
  const applied = await Promise.all([25, 33, 0].map(value => tracker.volume(player, value)));
  assert.equal(applied.at(-1), 0);
  assert.deepEqual(volumes.filter(args => args.length === 4).map(args => args.join(' ')), ['--volume 500 Spotify.exe 0']);
  t.mock.timers.tick(1000);
  child.stdout.emit('data', sample);
  assert.equal(levels.at(-1), 0);
  mixer.percent = 45;
  t.mock.timers.tick(1000);
  child.stdout.emit('data', sample);
  t.mock.timers.tick(1000);
  await settle();
  child.stdout.emit('data', sample);
  assert.equal(levels.at(-1), 0.25);
  const queued = tracker.volume(player, 20);
  tracker.watch(sender, 'QQMusic.exe');
  assert.equal(await queued, null);
  assert.equal(mixer.percent, 45);
});

test('Windows 静音后仍可用同一条滑杆恢复音量，退出才移除目标', async t => {
  const { tracker, states, apps, attach, mixer } = setup(t);
  await attach();
  assert.equal(await tracker.volume(player, 0), 0);
  t.mock.timers.tick(1750);
  assert.equal(states.at(-1), 'idle');
  assert.equal(apps.at(-1), player);
  assert.equal(await tracker.volume(player, 61), 61);
  mixer.alive = false;
  t.mock.timers.tick(1250);
  assert.equal(states.at(-1), 'idle');
  assert.equal(apps.at(-1), '');
});
