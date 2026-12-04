import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { pickAudioApp } = require('../electron/system-audio-sck.cjs') as {
  pickAudioApp: (apps: unknown, bundle: string) => { processId: number } | null;
};

/**
 * 这段匹配逻辑单独测，因为它错了最难查：
 * 表现出来是「静默抓了另一个 App」——界面上歌名对得上，避让却按别人的音量走。
 */

const apps = [
  { processId: 11, bundleIdentifier: 'com.apple.finder', applicationName: 'Finder' },
  { processId: 22, bundleIdentifier: 'com.netease.163music', applicationName: 'NeteaseMusic' },
  { processId: 33, bundleIdentifier: 'com.apple.Music', applicationName: 'Music' },
];

test('按 bundle id 精确命中（大小写不敏感）', () => {
  assert.equal(pickAudioApp(apps, 'com.netease.163music')?.processId, 22);
  assert.equal(pickAudioApp(apps, 'COM.APPLE.MUSIC')?.processId, 33);
});

test('bundle id 对不上时按 App 名兜底', () => {
  // 同一个播放器换版本后 bundle id 可能变（表里登记的是旧 id），
  // 这时靠 App 名找回来：条目里 bundleIdentifier 已经不是那个 id 了。
  const renamed = [{ processId: 44, bundleIdentifier: 'com.netease.163music.beta', applicationName: '网易云音乐' }];
  assert.equal(pickAudioApp(renamed, 'com.netease.163music')?.processId, 44);
});

test('找不到就返回 null，绝不猜一个不相干的 App', () => {
  assert.equal(pickAudioApp(apps, 'com.spotify.client'), null);
  // 只有一个 Finder 在列里时，不能拿它凑数
  assert.equal(pickAudioApp([apps[0]], 'com.netease.163music'), null);
});

test('空 bundle / 空列表都返回 null', () => {
  assert.equal(pickAudioApp(apps, ''), null);
  assert.equal(pickAudioApp(apps, '   '), null);
  assert.equal(pickAudioApp([], 'com.netease.163music'), null);
  assert.equal(pickAudioApp(null, 'com.netease.163music'), null);
});

test('条目缺字段不会抛', () => {
  assert.equal(pickAudioApp([{ processId: 1 }, { processId: 2, bundleIdentifier: null }], 'com.spotify.client'), null);
});
