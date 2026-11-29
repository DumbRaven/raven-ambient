import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

// pickAsset 只做纯比较，不碰网络。require 进 update.cjs 时顶层会拿到
// electron 的模块路径字符串（Node 环境下 require('electron') 返回路径），
// 解构出的 net/shell 是 undefined —— 只要不真的发请求就不会出错。
const require_ = createRequire(import.meta.url);
const { pickAsset } = require_('../electron/update.cjs');

const release = {
  tag_name: 'v0.5.1',
  assets: [
    { name: 'Raven-Ambient-v0.5.1-win-x64.zip', browser_download_url: 'https://g/win.zip' },
    { name: 'Raven-Ambient-v0.5.1-mac-arm64.zip', browser_download_url: 'https://g/mac.zip' },
  ],
};

test('Windows 上挑 win 的包', () => {
  const asset = pickAsset(release, 'win32');
  assert.equal(asset.name, 'Raven-Ambient-v0.5.1-win-x64.zip');
  assert.equal(asset.url, 'https://g/win.zip');
});

test('macOS 上挑 mac 的包，不能给 Windows 的 zip', () => {
  const asset = pickAsset(release, 'darwin');
  assert.equal(asset.name, 'Raven-Ambient-v0.5.1-mac-arm64.zip');
  assert.equal(asset.url, 'https://g/mac.zip');
});

test('没有对应平台的包就返回 null（不能拿错平台的包凑数）', () => {
  const onlyWin = { tag_name: 'v0.5.1', assets: [release.assets[0]] };
  assert.equal(pickAsset(onlyWin, 'darwin'), null);
  const onlyMac = { tag_name: 'v0.5.1', assets: [release.assets[1]] };
  assert.equal(pickAsset(onlyMac, 'win32'), null);
});

test('assets 缺失或形状不对时返回 null', () => {
  assert.equal(pickAsset({ tag_name: 'v1' }, 'darwin'), null);
  assert.equal(pickAsset(null, 'win32'), null);
});

test('没有 browser_download_url 时按 tag 拼直链', () => {
  const bare = { tag_name: 'v0.5.1', assets: [{ name: 'Raven-Ambient-v0.5.1-mac-arm64.zip' }] };
  const asset = pickAsset(bare, 'darwin');
  assert.equal(asset.url, 'https://github.com/DumbRaven/raven-ambient/releases/download/v0.5.1/Raven-Ambient-v0.5.1-mac-arm64.zip');
});
