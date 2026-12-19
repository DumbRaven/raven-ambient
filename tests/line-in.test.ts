import { test, type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { playerVolume } from '../src/system-audio-bridge.ts';
import assert from 'node:assert/strict';
import { cablePattern, findCable, LineIn, lineInError, openCable, type LineState, rawAudio, type InputDevice } from '../src/line-in.ts';

test('三项音频处理必须关掉，否则避让分析会被 AGC 破坏', () => {
  assert.equal(rawAudio.echoCancellation, false);
  assert.equal(rawAudio.noiseSuppression, false);
  assert.equal(rawAudio.autoGainControl, false);
});

test('按立体声抓取，单声道设备会走 OverconstrainedError 分支', () => {
  assert.equal(rawAudio.channelCount, 2);
});

test('常见浏览器错误都翻成中文，不会把英文原名甩给用户', () => {
  const cases: Array<[string, string]> = [
    ['NotAllowedError', '系统拒绝了录音权限'],
    ['NotReadableError', '虚拟声卡正被别的程序占用'],
    ['OverconstrainedError', '虚拟声卡不支持这个采样格式'],
  ];
  for (const [name, expected] of cases) {
    assert.equal(lineInError({ name }), expected);
  }
});

test('不认识的错误回落到原始 message', () => {
  assert.equal(lineInError({ name: 'WeirdError', message: '设备睡着了' }), '设备睡着了');
});

test('连 message 都没有时也有兜底文案', () => {
  assert.equal(lineInError(null), '未知原因');
  assert.equal(lineInError(undefined), '未知原因');
  assert.equal(lineInError({}), '未知原因');
});

const device = (label: string, id = label): InputDevice => ({ id, label });

test('优先挑名字里带 Cable Output 的那个端点', () => {
  const list = [device('麦克风 (USB Audio)'), device('CABLE Output (VB-Audio Virtual Cable)', 'cable'), device('线路输入')];
  assert.equal(findCable(list)?.id, 'cable');
});

test('名字里只有 VB-Audio 也能认出来（A+ 版驱动就是这样）', () => {
  const list = [device('麦克风'), device('VB-Audio Virtual Cable', 'vb')];
  assert.equal(findCable(list)?.id, 'vb');
});

test('一个都不像时返回 undefined，交给上层报「没找到虚拟声卡」', () => {
  assert.equal(findCable([device('麦克风 (BOYA CastMic G30)'), device('立体声混音')]), undefined);
  assert.equal(findCable([]), undefined);
});

test('macOS 上认得 BlackHole 2ch', () => {
  const list = [device('Mac mini扬声器'), device('BlackHole 2ch', 'bh'), device('27GX')];
  assert.equal(findCable(list)?.id, 'bh');
  assert.equal(cablePattern.test('BlackHole 2ch'), true);
  assert.equal(cablePattern.test('blackhole 16ch'), true);
});

test('优先选真实设备，不选 deviceId 为 default 的那条影子设备', () => {
  /**
   * macOS 会额外报一条 `Default - BlackHole 2ch (Virtual)`，它的 deviceId 是字面量
   * `default`；Electron 40 拿这个 id 去 getUserMedia 会抛 NotFoundError（实测），
   * 结果就是「明明看得到设备却打不开」，白白退回更差的那条路。
   * 所以只要存在带真 id 的同名设备，就必须选它。
   */
  const list = [device('Default - BlackHole 2ch (Virtual)', 'default'), device('BlackHole 2ch (Virtual)', 'real-bh')];
  assert.equal(findCable(list)?.id, 'real-bh');
  // 只剩影子设备时（极少见）也不能返回 undefined，否则看起来像「没装声卡」。
  assert.equal(findCable([device('Default - BlackHole 2ch (Virtual)', 'default')])?.id, 'default');
});

test('设备名里的空格与大小写都不影响匹配', () => {
  assert.equal(cablePattern.test('cable   output (vb-audio)'), true);
  assert.equal(cablePattern.test('CABLE Out'), true);
  assert.equal(cablePattern.test('vb-audio virtual cable'), true);
  assert.equal(cablePattern.test('麦克风阵列'), false);
});

function setup(t: TestContext, platform = 'win32') {
  const ipc = new EventEmitter();
  const sent: { channel: string; id: number; app: string; value?: number }[] = [];
  const states: LineState[] = [];
  let level = 0;
  const raven = {
    platform,
    send(channel: string, data: { id: number; app: string }) {
      sent.push({ channel, ...data });
      return true;
    },
    on(channel: string, listener: (payload: unknown) => void) {
      ipc.on(channel, listener);
      return () => ipc.off(channel, listener);
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { raven, setTimeout, clearTimeout } });
  const input = new LineIn({
    attachExternalLevel() {},
    setExternalLevel(value) { level = value; },
    detachExternalLevel() { level = 0; },
    attachLineIn() { assert.fail('正常跟随时不该访问音频流'); },
    detachLineIn() {},
  }, state => states.push(state));
  t.after(() => { input.close(); Reflect.deleteProperty(globalThis, 'window'); });
  return { input, ipc, sent, states, level: () => level };
}

for (const [platform, app] of [['win32', 'Spotify.exe'], ['darwin', 'com.spotify.client']]) {
  test(platform + ' 播放器先开，加载完成后首个采集目标正确，同播放器切歌不重启', async t => {
    const { input, ipc, sent, states, level } = setup(t, platform);
    input.retarget(app);
    input.open('');
    input.retarget(app);
    assert.deepEqual(sent.map(message => message.app), [app]);
    const id = sent[0].id;
    ipc.emit('line:state', { id, ok: true, reason: 'idle' });
    await Promise.resolve();
    ipc.emit('line:state', { id, ok: true, reason: 'live' });
    await Promise.resolve();
    ipc.emit('line:level', { id, level: 0.2 });
    assert.equal(level(), 0.2);
    assert.equal(states.at(-1)?.app, app);
    ipc.emit('line:state', { id, ok: true, reason: 'idle', app });
    await Promise.resolve();
    assert.equal(states.at(-1)?.app, app, '静音时仍要能操作绑定的音量');
    assert.equal(level(), 0);
    input.retarget('');
    assert.equal(level(), 0);
    assert.equal(sent.at(-1)?.app, '');
    ipc.emit('line:level', { id, level: 0.5 });
    assert.equal(level(), 0);
  });
}

test('关闭等待中的订阅后重开，旧结果和旧电平无效，权限拒绝后释放监听器', async t => {
  const { input, ipc, sent, states, level } = setup(t, 'darwin');
  input.open();
  input.close();
  input.open('com.apple.Music');
  const previous = sent[0].id;
  const id = sent.at(-1)!.id;
  assert.notEqual(id, previous);
  ipc.emit('line:state', { id: previous, ok: true, reason: 'live' });
  ipc.emit('line:level', { id: previous, level: 0.8 });
  await Promise.resolve();
  assert.equal(states.at(-1)?.kind, 'connecting');
  assert.equal(level(), 0);
  ipc.emit('line:state', { id, ok: false, reason: 'denied' });
  await Promise.resolve();
  assert.match(states.at(-1)!.error!, /屏幕与系统录音/);
  assert.equal(ipc.listenerCount('line:state'), 0);
  assert.equal(ipc.listenerCount('line:level'), 0);
  assert.equal(sent.filter(msg => msg.channel === 'line:stop').length, 2);
});

test('连接过程中换目标，接通后报错清零，重新连通后能继续避让', async t => {
  const { input, ipc, sent, states, level } = setup(t);
  input.open();
  input.retarget('Spotify.exe');
  const id = sent.at(-1)!.id;
  for (const ok of [true, false, true]) {
    ipc.emit('line:state', { id, ok, reason: ok ? 'live' : 'error' });
    await Promise.resolve();
    ipc.emit('line:level', { id, level: 0.15 });
    assert.equal(level(), ok ? 0.15 : 0);
    assert.equal(states.at(-1)?.kind, ok ? 'native' : 'none');
  }
});

test('音量读写按请求编号回送，读取不回写，目标切换的失败不冒充 0%', async t => {
  const { sent, ipc } = setup(t);
  const get = playerVolume('A');
  const set = playerVolume('B', 0);
  assert.equal(sent[0].value, undefined);
  assert.equal(sent[1].value, 0);
  ipc.emit('line:volume-result', { id: sent[1].id, value: 0 });
  ipc.emit('line:volume-result', { id: sent[0].id, value: null });
  assert.deepEqual(await Promise.all([get, set]), [null, 0]);
  assert.equal(ipc.listenerCount('line:volume-result'), 0);
});

test('虚拟输入消失时仅重试明确的设备，返回麦克风音轨时停止并拒绝接入', async t => {
  let calls = 0, stopped = 0;
  const mediaDevices = {
    enumerateDevices: async () => [{ kind: 'audioinput', label: 'CABLE Output', deviceId: 'cable' }],
    getUserMedia: async (options: MediaStreamConstraints) => {
      assert.deepEqual((options.audio as MediaTrackConstraints).deviceId, { exact: 'cable' });
      if (++calls === 1) throw new DOMException('设备刚被拔出', 'NotFoundError');
      const mic = { label: '内置麦克风', stop: () => stopped++ };
      return { getTracks: () => [mic], getAudioTracks: () => [mic] };
    },
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices });
  t.after(() => { Reflect.deleteProperty(navigator, 'mediaDevices'); });
  await assert.rejects(openCable(), { name: 'NotFoundError' });
  assert.equal(calls, 2);
  assert.equal(stopped, 1);
});

test('原生采集确认不可用后再查兼容设备，关闭时释放迟到的流', async t => {
  const { input, ipc, sent, states } = setup(t);
  let resolveStream!: (stream: unknown) => void;
  let enumerations = 0;
  const stream = new Promise(resolve => { resolveStream = resolve; });
  const mediaDevices = {
    enumerateDevices: async () => {
      enumerations++;
      return [{ kind: 'audioinput', label: 'CABLE Output', deviceId: 'virtual' }];
    },
    getUserMedia: () => stream,
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices });
  t.after(() => { Reflect.deleteProperty(navigator, 'mediaDevices'); });
  input.open('Spotify.exe');
  assert.equal(enumerations, 0);
  ipc.emit('line:state', { id: sent[0].id, ok: false, reason: 'unsupported' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(enumerations, 1);
  input.close();
  input.open('cloudmusic.exe');
  let stopped = 0;
  const track = { label: 'CABLE Output', stop: () => stopped++ };
  resolveStream({ getTracks: () => [track], getAudioTracks: () => [track] });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(stopped, 1);
  assert.equal(states.at(-1)?.kind, 'connecting');
  assert.equal(sent.at(-1)?.app, 'cloudmusic.exe');
});
