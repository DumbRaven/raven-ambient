/**
 * 页面侧「外部播放器」音频的桥（mac 的 ScreenCaptureKit / Windows 的 process loopback）。
 *
 * 与 src/audio-tap-bridge.ts 的区别要说清楚，免得后来者以为这是重复的：
 *   audio-tap     —— 老的 Core Audio tap 子进程，把 PCM 推过来拼成 MediaStream，
 *                    声音进 WebAudio。它是「没有设备也能抓到系统音频」的兜底。
 *   system-audio  —— 系统自带的按 App 抓取，**只推电平**，不走音频图。
 *                    外部音乐本来就由别的 App 直接放给扬声器，我们只需要知道它多响。
 *
 * 只推电平这件事很关键：它把「外部音乐」从音频链路里摘出去了，
 * 于是不会出现「自己的环境音被自己的抓取抓回来」那种回环。
 *
 * 两个平台各有一个主进程实现（`electron/system-audio.cjs` 里分派）：
 *   darwin → electron/system-audio-sck.cjs
 *   win32  → electron/system-audio-win.cjs
 * 对页面来说它们没区别：同一组通道 `line:watch` / `line:stop` / `line:level` / `line:state`。
 */

type Raven = {
  platform?: string;
  send: (channel: string, payload?: unknown) => boolean;
  on: (channel: string, handler: (payload: never) => void) => () => void;
};

function raven(): Raven | undefined {
  return (window as unknown as { raven?: Raven }).raven;
}

/** 这台机器上这条路存不存在（只看平台与 preload，不看授权/系统版本）。 */
export function nativeAudioPlatform(): boolean {
  const platform = raven()?.platform;
  return platform === 'darwin' || platform === 'win32';
}

/** 起一路抓取的结果。`reason` 只在 ok:false 时有意义。 */
export type NativeStart = { ok: boolean; reason?: 'missing' | 'denied' | 'error' | 'unsupported'; off: () => void };

/**
 * 请主进程开始抓某个播放器。
 *
 * 返回的 Promise 在第一句有结论的 state 上结算——注意「已挂上」不等于「有声音」：
 * 播放器暂停着的时候本来就该静音，所以 ok:true 只表示这条路通了。
 *
 * 4 秒还没结论按 error 结算：主进程那边最长 3 秒重试一次就应当有话说，
 * 超过这个时间说明 IPC 那头卡住了，让上层退回兜底比一直转圈好。
 */
export function startNativeWatch(target: string, onLevel: (level: number) => void): Promise<NativeStart> {
  const api = raven();
  if (!api || !nativeAudioPlatform()) return Promise.resolve({ ok: false, reason: 'unsupported', off: () => {} });

  return new Promise<NativeStart>(resolve => {
    let settled = false;
    let offLevel = () => {};
    let offState = () => {};
    const off = () => {
      offLevel();
      offState();
      api.send('line:stop');
    };
    const finish = (result: { ok: boolean; reason?: NativeStart['reason'] }) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, off });
    };

    offLevel = api.on('line:level', payload => {
      const level = typeof payload === 'number' && Number.isFinite(payload) ? Math.max(0, Math.min(1, payload)) : 0;
      onLevel(level);
    });
    offState = api.on('line:state', payload => {
      const state = payload as { ok?: boolean; reason?: string } | null;
      if (state && state.ok === true) { finish({ ok: true }); return; }
      const reason = state && typeof state.reason === 'string' ? state.reason : 'error';
      finish({ ok: false, reason: reason === 'denied' || reason === 'missing' ? reason : 'error' });
    });

    if (!api.send('line:watch', target)) { finish({ ok: false, reason: 'missing' }); return; }
    window.setTimeout(() => finish({ ok: false, reason: 'error' }), 4000);
  });
}
