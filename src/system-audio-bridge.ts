/** 两端都按应用抓取。目标变更与重新连接各有独立的订阅号。 */
type Raven = {
  platform?: string;
  send: (channel: string, payload?: unknown) => boolean;
  on: (channel: string, handler: (payload: unknown) => void) => () => void;
};

function raven(): Raven | undefined {
  return typeof window === 'undefined' ? undefined : (window as unknown as { raven?: Raven }).raven;
}

export function nativeAudioPlatform(): boolean {
  const platform = raven()?.platform;
  return platform === 'darwin' || platform === 'win32';
}

export type NativeState = {
  ok: boolean;
  reason: 'live' | 'idle' | 'missing' | 'denied' | 'error' | 'unsupported';
  app?: string;
  others?: string[];
};

let sequence = 0;

/** idle 之后可能有首帧，也可能在运行中断流，必须持续接收状态。 */
export function watchNative(app: string, onState: (state: NativeState) => void, onLevel: (level: number) => void) {
  const api = raven()!;
  const id = ++sequence;
  const timer = window.setTimeout(() => onState({ ok: false, reason: 'error' }), 5000);
  const offState = api.on('line:state', payload => {
    const state = payload as NativeState & { id: number };
    if (state?.id !== id) return;
    window.clearTimeout(timer);
    onState(state);
  });
  const offLevel = api.on('line:level', payload => {
    const frame = payload as { id: number; level: number };
    if (frame?.id === id) onLevel(Number.isFinite(frame.level) ? Math.max(0, Math.min(1, frame.level)) : 0);
  });
  if (!api.send('line:watch', { id, app })) {
    window.clearTimeout(timer);
    queueMicrotask(() => onState({ ok: false, reason: 'missing' }));
  }
  return () => {
    window.clearTimeout(timer);
    offState();
    offLevel();
    api.send('line:stop', { id });
  };
}

/** 读写均返回实际会话值。目标切换或播放器不支持单独音量时返回 null。 */
export function playerVolume(app: string, value?: number): Promise<number | null> {
  const api = raven();
  if (!api || !app) return Promise.resolve(null);
  const id = ++sequence;
  return new Promise(resolve => {
    const finish = (level: number | null) => {
      window.clearTimeout(timer);
      off();
      resolve(level);
    };
    const timer = window.setTimeout(() => finish(null), api.platform === 'darwin' ? 16000 : 3500);
    const off = api.on('line:volume-result', payload => {
      const reply = payload as { id: number; value: number };
      if (reply?.id !== id) return;
      finish(Number.isFinite(reply.value) ? Math.round(Math.max(0, Math.min(100, reply.value))) : null);
    });
    if (!api.send('line:volume', { id, app, value })) finish(null);
  });
}
