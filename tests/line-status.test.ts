import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineStatusText, type LineStatusInput } from '../src/line-status.ts';

const base: LineStatusInput = {
  player: '',
  level: 0,
  ducked: false,
  live: false,
  error: '',
  hint: '',
  cableMissing: false,
  cableHint: '没接上虚拟声卡（要装 VB-Cable）。',
};

test('有声音时把播放器名字带出来，用户能核对抓的是不是自己要的那个', () => {
  const ducked = lineStatusText({ ...base, player: '网易云音乐', level: 0.2, ducked: true, live: true });
  assert.equal(ducked, '收到外部音乐（网易云音乐） · 环境音正在退让');
  const notDucked = lineStatusText({ ...base, player: 'PotPlayer', level: 0.2, live: true });
  assert.equal(notDucked, '收到外部音乐（PotPlayer） · 环境音没有退让');
});

test('接上了但还没出声时说的是「正在跟随谁」，而不是干等', () => {
  assert.equal(lineStatusText({ ...base, player: 'PotPlayer', live: true }), '正在跟随 PotPlayer，等待声音');
});

test('没有播放器在放和源断了是两件事，不能都说成断开', () => {
  // lineLive 挂着 true 但 app 已经空了（播放器被关掉，实测就是这样）：
  // 必须说「没找到」，否则界面一直挂着「正在跟随，等待声音」。
  assert.equal(lineStatusText({ ...base, player: '', live: true }), '没找到正在播放的程序');
  assert.equal(lineStatusText({ ...base, player: '' }), '没找到正在播放的程序');
  assert.equal(
    lineStatusText({ ...base, player: 'PotPlayer' }),
    '音频来源断开了 · 关掉再打开这个开关可以重连',
  );
});

test('装驱动这一类失败要盖过「没找到播放器」', () => {
  assert.equal(lineStatusText({ ...base, error: '系统拒绝了录音权限' }), '外部音乐没有接通');
  assert.equal(lineStatusText({ ...base, hint: '在「屏幕与系统录音」里打开开关' }), '在「屏幕与系统录音」里打开开关');
  assert.equal(lineStatusText({ ...base, cableMissing: true }), base.cableHint);
});

test('另一个播放器也在响时，说清跟的是谁、还有谁在放', () => {
  assert.equal(
    lineStatusText({ ...base, player: 'Chrome', level: 0.2, ducked: true, live: true, others: ['PotPlayer'] }),
    '收到外部音乐（Chrome） · 环境音正在退让（PotPlayer 也在放）',
  );
  // 只有一个播放器时不能多出个空括号
  assert.equal(
    lineStatusText({ ...base, player: 'Chrome', level: 0.2, ducked: true, live: true, others: [] }),
    '收到外部音乐（Chrome） · 环境音正在退让',
  );
});

test('一条很低的底噪不算「收到声音」', () => {
  // 0.02 是判据：低于它（含 0.001 这种尾巴）不能触发「收到外部音乐」。
  assert.equal(lineStatusText({ ...base, player: 'PotPlayer', level: 0.019, live: true }), '正在跟随 PotPlayer，等待声音');
});
