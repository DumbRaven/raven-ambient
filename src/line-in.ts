import { askMicrophone } from './mic-access.ts';
import { tapPlatform } from './audio-tap-bridge.ts';
import { openSystemAudio, systemAudioHint } from './system-audio.ts';
import { nativeAudioPlatform, watchNative, type NativeState } from './system-audio-bridge.ts';
import type { RoomPlayer } from './player.ts';

/** 一个可以拿来当「外部音乐」的音频输入设备。 */
export type InputDevice = { id: string; label: string };

/**
 * 浏览器默认会给麦克风开三项处理：回声消除、降噪、自动增益。
 * 它们会让电平不再线性（实测同一段声音 10 倍音量差只测出 5.86 倍），
 * 而避让包络是靠电平判断「音乐响不响」的，所以必须全部关掉。
 * 这些约束只能在 getUserMedia 时一次传入，事后 applyConstraints 会抛
 * OverconstrainedError，所以这里写成常量，不允许调用方漏传。
 */
export const rawAudio: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
};

/** 仅原生接口不可用时接入已安装的虚拟设备，拒绝任何未经确认的麦克风。 */
export const cablePattern = /cable\s*(output|out)|vb-?audio\s*(virtual\s*)?cable|blackhole/i;

const fallbackName = (index: number) => `音频输入 ${index + 1}`;

/**
 * 列出所有音频输入。
 * 没有拿到录音权限时浏览器会隐藏设备名，这里给出占位名。
 */
export async function listInputs(): Promise<InputDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter(device => device.kind === 'audioinput')
    .map((device, index) => ({ id: device.deviceId, label: device.label || fallbackName(index) }));
}

/**
 * 找出虚拟声卡的输出端点。
 * 优先精确匹配「CABLE Output」，退而求其次接受任何 VB-Audio 的输入端点，
 * 免得用户装的是 A+ 版或者换了驱动包就找不到。
 */
export function findCable(devices: InputDevice[]): InputDevice | undefined {
  /**
   * 先剔掉「Default - …」那条。
   *
   * macOS 的 enumerateDevices 会把当前默认设备再报一条，label 形如
   * `Default - BlackHole 2ch (Virtual)`，而它的 deviceId 就是字面量 `default`。
   * Electron 40 在这台机器上拿 `deviceId: { exact: 'default' }` 去 getUserMedia
   * 会直接抛 `NotFoundError: Requested device not found`（实测），
   * 于是「能找到设备却打不开」，白白退回更差的那条路。
   * 真实设备那条（`BlackHole 2ch (Virtual)`）带的是真 id，必须优先选它。
   */
  const usable = devices.filter(device => device.id && device.id !== 'default' && !/^default\s*-/i.test(device.label));
  const pool = usable.length ? usable : devices;
  const exact = pool.find(device => /cable\s*output|blackhole\s*2ch/i.test(device.label));
  if (exact) return exact;
  return pool.find(device => cablePattern.test(device.label));
}

/** 只打开匹配的设备。拔插导致 ID 变化时重新枚举一次，绝不回放默认输入。 */
export async function openCable(signal?: AbortSignal): Promise<MediaStream> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const target = findCable(await listInputs());
    signal?.throwIfAborted();
    if (!target?.id) break;
    // 仅在已确认目标是兼容设备后，才由 Mac 请求录音输入权限。
    if (attempt === 0 && nativeAudioPlatform() && tapPlatform() === 'darwin') {
      if (!await askMicrophone(signal)) throw new DOMException('录音输入未获授权', 'NotAllowedError');
      signal?.throwIfAborted();
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...rawAudio, deviceId: { exact: target.id } }, video: false,
      });
      const tracks = stream.getAudioTracks();
      if (!signal?.aborted && tracks.length === 1 && cablePattern.test(tracks[0].label)) return stream;
      for (const track of stream.getTracks()) track.stop();
      signal?.throwIfAborted();
    } catch (error) {
      const name = (error as DOMException)?.name;
      if (name !== 'NotFoundError' && name !== 'OverconstrainedError') throw error;
    }
  }
  throw new DOMException('找不到可用的虚拟音频输入', 'NotFoundError');
}

export type LineState = {
  kind: 'none' | 'connecting' | 'native' | 'stream' | 'tap';
  app?: string;
  receiving?: boolean;
  others?: string[];
  error?: string;
  hint?: string;
};

type Playback = Pick<RoomPlayer, 'attachExternalLevel' | 'detachExternalLevel' | 'setExternalLevel' | 'attachLineIn' | 'detachLineIn'>;

/** 一次外部模式只持有一条输入。播放器切换只重建按应用采集的那一路。 */
export class LineIn {
  private target = '';
  private session?: AbortController;
  private stream?: MediaStream;
  private stopNative?: () => void;
  private attached = false;
  private fallback = false;
  private player: Playback;
  private report: (state: LineState) => void;

  constructor(player: Playback, report: (state: LineState) => void) {
    this.player = player;
    this.report = report;
  }

  open(initialApp?: string) {
    const app = initialApp || this.target;
    this.close();
    this.target = app;
    const session = this.session = new AbortController();
    this.report({ kind: 'connecting' });
    if (!nativeAudioPlatform()) {
      void this.openFallback(session.signal, 'unsupported');
      return;
    }
    this.stopNative = watchNative(app, state => {
      // 测试桥也允许同步回信，先让 watchNative 把清理函数交出来。
      queueMicrotask(() => {
        if (!session.signal.aborted && !this.fallback) this.onState(state, session.signal);
      });
    }, level => {
      if (!session.signal.aborted && this.attached) this.player.setExternalLevel(level);
    });
  }

  retarget(app: string) {
    if (app === this.target) return;
    this.target = app;
    if (this.session && !this.fallback) this.open();
  }

  private onState(state: NativeState, signal: AbortSignal) {
    if (!state.ok) {
      this.detachNative();
      if (state.reason === 'unsupported' || state.reason === 'missing') {
        void this.openFallback(signal, state.reason);
        return;
      }
      if (state.reason === 'denied') this.close();
      this.report({ kind: 'none', error: state.reason === 'denied' ? systemAudioHint('denied') : '系统音频暂时不可用' });
      return;
    }
    if (!this.attached) {
      this.player.attachExternalLevel();
      this.attached = true;
    }
    if (state.reason === 'idle') this.player.setExternalLevel(0);
    const receiving = state.reason === 'live';
    const app = state.app ?? (receiving ? this.target : '');
    this.report({ kind: 'native', app, receiving, others: state.others });
  }

  private async openFallback(signal: AbortSignal, reason: 'missing' | 'unsupported') {
    this.fallback = true;
    this.stopNative?.();
    this.stopNative = undefined;
    try {
      let stream: MediaStream;
      let kind: 'stream' | 'tap' = 'stream';
      let hint: string | undefined;
      try {
        stream = await openCable(signal);
      } catch (error) {
        if (signal.aborted) return;
        if ((error as DOMException)?.name !== 'NotFoundError') throw error;
        if (tapPlatform() !== 'darwin') {
          this.report({ kind: 'none', error: systemAudioHint(reason) });
          return;
        }
        const result = await openSystemAudio(signal, reason => {
          if (signal.aborted) return;
          this.close();
          this.report({ kind: 'none', error: systemAudioHint(reason) });
        });
        if (signal.aborted) return;
        if (!result.ok) {
          this.report({ kind: 'none', error: systemAudioHint(result.reason) });
          return;
        }
        stream = result.stream;
        kind = 'tap';
        if (result.silent) hint = systemAudioHint('silent');
      }
      if (signal.aborted) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.stream = stream;
      this.player.attachLineIn(stream, kind === 'stream');
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (signal.aborted) return;
          this.close();
          this.report({ kind: 'none', error: '音频输入已断开' });
        }, { once: true });
      }
      this.report({ kind, hint });
    } catch (error) {
      if (signal.aborted) return;
      this.close();
      this.report({ kind: 'none', error: lineInError(error) });
    }
  }

  private detachNative() {
    if (this.attached) this.player.detachExternalLevel();
    this.attached = false;
  }

  close() {
    this.session?.abort();
    this.session = undefined;
    this.stopNative?.();
    this.stopNative = undefined;
    this.detachNative();
    if (this.stream) {
      this.player.detachLineIn();
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = undefined;
    }
    this.fallback = false;
    this.target = '';
  }
}

/** 兼容设备的错误在设置里显示，并允许单独重连。 */
export function lineInError(error: unknown): string {
  const name = (error as { name?: string })?.name;
  if (name === 'NotAllowedError') return '系统拒绝了录音权限';
  if (name === 'NotReadableError') return '虚拟声卡正被别的程序占用';
  if (name === 'OverconstrainedError') return '虚拟声卡不支持这个采样格式';
  const message = (error as { message?: string })?.message;
  return message || '未知原因';
}
