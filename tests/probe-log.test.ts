import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('日志终端消失后，后台探针反复写标准输出和错误流都能继续，其他错误仍会上报', () => {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const source = readFileSync(new URL('../tools/probe/log-pipe.cjs', import.meta.url), 'utf8');
  runInNewContext(source, { process: { stdout, stderr } });
  for (const stream of [stdout, stderr]) {
    const closed = Object.assign(new Error('closed pipe'), { code: 'EPIPE' });
    stream.emit('error', closed);
    stream.emit('error', closed);
    const full = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    assert.throws(() => stream.emit('error', full), full);
  }
});
