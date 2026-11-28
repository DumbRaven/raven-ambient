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

/**
 * 请主进程问一次系统「麦克风」权限（macOS 会弹授权框）。
 *
 * 返回是否已获得。没有 preload（tools/probe 自己建的窗口）时按「已获得」处理：
 * 探针不需要权限桥，让随后的 getUserMedia 自己报真实错误，比在这里假装被拒要好查。
 *
 * 40 秒还没回音也按「已获得」结算：系统框可能被用户无视，
 * 这一步不能把整个开关永远卡在「正在接」。
 */
export function askMicrophone(): Promise<boolean> {
  const ipc = channel();
  if (!ipc) return Promise.resolve(true);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (granted: boolean) => { if (settled) return; settled = true; off(); resolve(granted); };
    const off = ipc.on('mic:result', (payload) => finish(payload === true));
    if (!ipc.send('mic:ask', null)) { finish(true); return; }
    window.setTimeout(() => finish(true), 40_000);
  });
}
