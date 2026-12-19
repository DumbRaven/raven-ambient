import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

/**
 * `pickProcessForApp` 是 Windows 那条路上唯一「会猜错」的地方：
 * 猜错进程就等于把别人的声音当成外部音乐，环境音会莫名其妙地退让。
 * 所以这里逐种输入形态都钉住，包括「看起来像但必须返回 null」的那几种。
 */
const require = createRequire(import.meta.url);
const { pickProcessForApp, rmsOf } = require('../electron/system-audio-win.cjs') as {
  pickProcessForApp: (list: { name: string; pid: number }[], app: string) => { name: string; pid: number } | null;
  rmsOf: (buffer: Buffer) => number;
};

const list = [
  { name: 'explorer.exe', pid: 100 },
  { name: 'CloudMusic.exe', pid: 200 },
  { name: 'Music.UI.exe', pid: 300 },
  { name: 'msedge.exe', pid: 400 },
];

test('now-playing 直接给 exe 名时精确命中', () => {
  assert.deepEqual(pickProcessForApp(list, 'CloudMusic.exe'), { name: 'CloudMusic.exe', pid: 200 });
});

test('大小写不同也能命中，且不给 .exe 也行', () => {
  assert.deepEqual(pickProcessForApp(list, 'cloudmusic'), { name: 'CloudMusic.exe', pid: 200 });
});

test('打包分发的 AUMID 走别名表', () => {
  assert.deepEqual(
    pickProcessForApp(list, 'Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic'),
    { name: 'Music.UI.exe', pid: 300 },
  );
});

test('浏览器来源也能接（AUMID 形如 MSEdge 的进程名）', () => {
  assert.deepEqual(pickProcessForApp(list, 'msedge.exe'), { name: 'msedge.exe', pid: 400 });
  assert.equal(pickProcessForApp(list, 'msedgewebview2.exe'), null);
  assert.equal(pickProcessForApp(list, 'C:\\Apps\\CloudMusic.exe')?.pid, 200);
});

test('认不出来就返回 null，绝不猜一个凑数', () => {
  assert.equal(pickProcessForApp(list, 'Spotify.exe'), null);
  assert.equal(pickProcessForApp(list, ''), null);
  assert.equal(pickProcessForApp([], 'CloudMusic.exe'), null);
});

test('太短的包含关系不参与匹配，免得 qq 命中一堆无关进程', () => {
  assert.equal(pickProcessForApp([{ name: 'qqhelper.exe', pid: 1 }], 'qq'), null);
});

test('RMS 按 int16 满量程归一：满幅方波接近 1，静音是 0', () => {
  const loud = Buffer.alloc(8);
  loud.writeInt16LE(32767, 0);
  loud.writeInt16LE(32767, 2);
  loud.writeInt16LE(32767, 4);
  loud.writeInt16LE(32767, 6);
  assert.ok(rmsOf(loud) > 0.99);
  assert.equal(rmsOf(Buffer.alloc(8)), 0);
});
