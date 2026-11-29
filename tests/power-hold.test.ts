import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * 防睡眠的页面侧只做一件事：把「在响 / 不响了」转成一条 `power:hold` 消息。
 * 真正的 `powerSaveBlocker` 在主进程里，node 下起不来 Electron，所以这里只测桥。
 *
 * 为什么值得一条测试：这个桥的失效方式是**静默**的——少一条通道、名字写错，
 * 表现只是「电脑该睡还是睡」，没人会去查。至少让「发的是哪条通道、参数是什么」
 * 在 diff 里显形。
 */
const { holdAwake } = await import('../src/power-hold.ts');

function withRaven(send: (channel: string, payload: unknown) => boolean) {
  const sent: Array<[string, unknown]> = [];
  (globalThis as unknown as { window: unknown }).window = {
    raven: { send: (channel: string, payload: unknown) => { sent.push([channel, payload]); return send(channel, payload); } },
  };
  return sent;
}

test('在响时发 power:hold true', () => {
  const sent = withRaven(() => true);
  holdAwake(true);
  assert.deepEqual(sent, [['power:hold', true]]);
});

test('停下时发 power:hold false，且非布尔值一律按 false', () => {
  const sent = withRaven(() => true);
  holdAwake(false);
  holdAwake(0 as unknown as boolean);
  assert.deepEqual(sent, [['power:hold', false], ['power:hold', false]]);
});

test('没有 preload 的窗口（探针）不抛错', () => {
  (globalThis as unknown as { window: unknown }).window = {};
  assert.doesNotThrow(() => holdAwake(true));
});
