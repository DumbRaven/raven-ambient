import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cablePattern, findCable, isRetriable, LineIn, lineInError, noCableHint, rawAudio, type InputDevice } from '../src/line-in.ts';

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

test('没有声卡不是可重试的失败，不占用「再试一次」那个位置', () => {
  // 判据：设备没装时重试必然再失败，所以它走状态说明（noCableHint）而不是错误块。
  assert.equal(isRetriable({ name: 'NotFoundError' }), false);
  assert.equal(isRetriable({ name: 'NotAllowedError' }), true);
  assert.equal(isRetriable({ name: 'NotReadableError' }), true);
  assert.equal(isRetriable({ name: 'OverconstrainedError' }), true);
  assert.equal(isRetriable(null), true);
  // 不可重试的原因不该再借 lineInError 说成「先装好 VB-Cable 再打开这个开关」——
  // 开关已经开着了，那句话会让人去做一件已经做完的事。
  // 这个场景没有「再试一次」按钮，所以文案必须自带重连的出路；也不能指向那个按钮。
  assert.equal(noCableHint('other'), '没接上虚拟声卡（要装 VB-Cable）。只有歌名，环境音不会自动避让；装好之后关掉再打开这个开关。');
  // mac 上 VB-Cable 不存在，必须指向 BlackHole，否则用户会去找一个装不了的东西。
  assert.ok(noCableHint('darwin').includes('BlackHole'), 'mac 上应当引导装 BlackHole');
  assert.ok(!noCableHint().includes('再试一次'), '这里不该出现「再试一次」——按钮没装在这个场景');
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

test('还没接上 native 时收到的重指目标要记下来，等 open() 成功后补上', async () => {
  // 冷启动实测：now-playing 先到、open() 还在 await，App 的 retarget effect 那会儿
  // kind 还不是 'native'，直接 return 就把目标丢了 —— 之后 app 字段不再变化，
  // effect 也不会重跑，界面就一直是「已接上音频来源，等待声音」而电平恒 0。
  const line = new LineIn();
  await line.retarget('PotPlayerMini64.exe');
  assert.equal((line as unknown as { pendingBundle: string }).pendingBundle, 'PotPlayerMini64.exe');
  // 空目标与无效目标不该占住这个位置；重复同一个目标也不必反复重建。
  const blank = new LineIn();
  await blank.retarget('');
  assert.equal((blank as unknown as { pendingBundle: string }).pendingBundle, '');
});
