/**
 * 麦克风权限的页面侧桥。
 *
 * 为什么需要它：macOS 26 起「系统设置 → 隐私与安全性 → 麦克风」是**只读记录**——
 * 那一页没有「+」按钮，只有 app 自己请求过一次、系统弹过授权框、用户点了允许，
 * 条目才会出现。换句话说，权限只能由 app 自己开口要，用户没法在设置里预先添加。
 * （「录屏与系统录音」那页不同，那边有 +，可以手动把 app 拖进去。）
 *
 * 不先要这一下，getUserMedia 拿到的不是「权限被拒」，而是
 * `NotFoundError: Requested device not found`——因为系统直接把设备藏了。
 * 那种报错会被上层当成「这台机器没装声卡」，用户就会去重装一个已经装好的东西。
 *
 * Windows 上不需要：那边 getUserMedia 自己会弹框，且设备也照常列出来。
 */

type RavenChannel = {
  send: (channel: string, payload: unknown) => boolean;
  on: (channel: string, handler: (payload: unknown) => void) => () => void;
};

/** 见 electron/preload.cjs。 */
function channel(): RavenChannel | undefined {
  return (window as Window & { raven?: RavenChannel }).raven;
}

/** 只在 Mac 确认存在兼容输入时请求。关闭模式也要清理等待中的监听。 */
export function askMicrophone(signal?: AbortSignal): Promise<boolean> {
  const ipc = channel();
  if (!ipc || signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const cancel = () => finish(false);
    const finish = (granted: boolean) => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      off();
      resolve(granted);
    };
    const timer = window.setTimeout(cancel, 40000);
    const off = ipc.on('mic:result', payload => finish(payload === true));
    signal?.addEventListener('abort', cancel, { once: true });
    if (!ipc.send('mic:ask', null)) cancel();
  });
}
