import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineStatusText, type LineStatusInput } from '../src/line-status.ts';

const base: LineStatusInput = { player: 'Spotify', level: 0, ducked: false, live: true };

test('收到声音时显示正在跟随的播放器和真实避让状态', () => {
  assert.equal(lineStatusText({ ...base, level: 0.2, ducked: true }), 'Spotify · 环境音正在退让');
  assert.equal(lineStatusText({ ...base, level: 0.2 }), 'Spotify · 正在播放');
});

test('静音和播放器退出分开显示，断开时忽略残留电平', () => {
  assert.equal(lineStatusText(base), 'Spotify · 等待播放');
  assert.equal(lineStatusText({ ...base, player: '' }), '等待播放器');
  assert.equal(lineStatusText({ ...base, player: '', live: false }), '等待播放器');
  assert.equal(lineStatusText({ ...base, live: false, level: 1 }), '音频输入已断开');
});

test('播放器报告正在播放和系统只报告音频活跃时采用不同表述', () => {
  const input = { ...base, others: ['Chrome', 'Chrome'], level: 0.2 };
  assert.equal(lineStatusText(input), 'Spotify · 正在播放（Chrome 也在放）');
  assert.equal(lineStatusText({ ...input, activeOutputs: true }), 'Spotify · 正在播放（Chrome 音频活跃）');
});

test('底噪时显示等待，回退通道的诊断只在无声时显示', () => {
  assert.equal(lineStatusText({ ...base, level: 0.019 }), 'Spotify · 等待播放');
  assert.equal(lineStatusText({ ...base, hint: '检查权限' }), '检查权限');
  assert.equal(lineStatusText({ ...base, hint: '检查权限', level: 0.6 }), 'Spotify · 正在播放');
});
