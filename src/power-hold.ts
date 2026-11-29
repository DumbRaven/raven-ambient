/**
 * 播放期间别让系统睡着。
 *
 * 为什么要在主进程做：页面里的 WebAudio 能让声音继续放，但**「系统要不许睡」这件事
 * 只有主进程能声明**（`powerSaveBlocker`）。只靠音频本身并不保险——Windows 上
 * 装了声卡驱动的机器仍可能进睡眠，Mac 上合盖后直接中断。
 *
 * 用的是 `prevent-app-suspension` 而不是 `prevent-display-sleep`：我们要的是
 * 「系统别因为空闲把我挂起」，**屏幕仍然可以按用户的设置关掉**。用后者会让
 * 显示器永远亮着，那是另一种打扰。
 *
 * 只有「有声音在响」时才按住：暂停、停止、没有唱片时不持有，否则等于给用户
 * 装了一个关不掉的防睡眠开关。
 */

type RavenChannel = { send: (channel: string, payload: unknown) => boolean };

/** 见 electron/preload.cjs。 */
function channel(): RavenChannel | undefined {
  return (window as Window & { raven?: RavenChannel }).raven;
}

/**
 * 告诉主进程「现在有声音在放 / 现在没有了」。
 *
 * 没有 preload（`tools/probe` 自己建的窗口）时静默什么都不做：探针不需要防睡眠，
 * 也不该因为少一条通道就报错。
 */
export function holdAwake(on: boolean): void {
  channel()?.send('power:hold', on === true);
}
