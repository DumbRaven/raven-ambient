/** 仅在 Mac 原生按应用采集不可用时兼容旧版 Core Audio tap。 */
import { listenTap, startTap, stopTap } from './audio-tap-bridge.ts';
import { TapStream, type TapMessage } from './audio-tap.ts';

/** 抓取没成的原因。每一种对应一句不同的话，不能混成一句「没声音」。 */
export type TapReason = 'unsupported' | 'denied' | 'missing' | 'error' | 'silent';

/**
 * `silent` 是唯一一个「流交出去了但可能没声音」的结果。
 *
 * 它不能算失败：流是真的（页面据此可以建音频图、可以让环境音避让），
 * 只是我们等了两秒半没见到非零字节。这在两种情况下会正常发生——
 * 播放器暂停着、或者系统没给权限。两者的共同点是「用户需要被告诉一声」，
 * 所以走 ok:true + silent 标记，让上层把话写在设置面板里，而不是把整条路判死。
 */
export type TapResult =
  | { ok: true; stream: MediaStream; silent?: boolean }
  | { ok: false; reason: TapReason; detail: string };

/**
 * 等第一条「有结论」的状态消息的超时。
 *
 * `starting` 那一条只说「平台对、二进制在、进程在起」，真正的结论在后面
 * （live / silent / denied）。主进程那边宽限期是 2.5 秒，所以正常最多等 2.5 秒；
 * 5 秒还没结论说明这条路卡住了，那时候退回「没接上」比一直转圈好。
 */
const CONCLUDE_MS = 5000;

/**
 * 主进程报上来的状态名 → 页面用的失败原因。
 *
 * `idle` 是「我们自己把它停了」，页面不必显示任何东西，归到 error 只是兜底
 * （正常情况下开关一关，这条路已经没人听了）。
 */
function reasonOf(state: string): TapReason {
  if (state === 'missing') return 'missing';
  if (state === 'unsupported') return 'unsupported';
  if (state === 'denied') return 'denied';
  if (state === 'silent') return 'silent';
  return 'error';
}

/**
 * 开一路系统音频。
 *
 * 返回失败而不是抛异常：调用方（LineIn.open）要按原因决定显示哪句话，
 * 而「用户没给权限」和「程序坏了」是两件事，用异常类型区分不如显式返回清楚。
 */
export function openSystemAudio(signal: AbortSignal, onLost: (reason: TapReason) => void): Promise<TapResult> {
  return new Promise<TapResult>(resolve => {
    const tap = new TapStream();
    const stream = tap.open();
    if (!stream) {
      resolve({ ok: false, reason: 'unsupported', detail: '这个运行环境没有 MediaStreamTrackGenerator' });
      return;
    }

    let settled = false;
    // 这两个先声明成 undefined，下面 finish 里用 `?.` 兜住：
    // finish 可能在 timer / off 赋值之前就被同步调用（比如 startTap() 立刻返回 false），
    // 那时访问会抛 TDZ 的 `Cannot access before initialization`。
    let timer: number | undefined;
    let off: (() => void) | undefined;

    const disconnect = () => {
      if (!off) return;
      off();
      off = undefined;
      tap.close();
      stopTap();
    };
    const finish = (result: TapResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      if (!result.ok) disconnect();
      resolve(result);
    };

    signal.addEventListener('abort', () => {
      if (settled) disconnect();
      else finish({ ok: false, reason: 'error', detail: '已取消' });
    }, { once: true });

    timer = window.setTimeout(() => {
      finish({ ok: false, reason: 'error', detail: '系统音频没有响应' });
    }, CONCLUDE_MS);

    // 先订阅再发 start：主进程收到 start 之后会立刻推 asking，
    // 反过来先发再订阅会漏掉开头几条（表现是偶尔要多点一次开关）。
    off = listenTap((message: TapMessage) => {
      if (message.type === 'pcm') { tap.write(message); return; }
      // starting 只说明「平台对、二进制在、进程刚起」，还没有结论。
      // 把它当成失败会让开关一按下去就显示「没接上」，而进程才刚 spawn。
      if (message.state === 'starting') return;
      if (message.state === 'live') { finish({ ok: true, stream }); return; }
      // silent：两秒半没见到非零字节。流是真的，照给出去，只是打个标记
      // 让上层在设置面板里说一句「如果播放器正在播放仍然没声音，去开权限」。
      // 这里**不能**当成失败——播放器暂停着的时候，静音才是正确结果。
      if (message.state === 'silent') { finish({ ok: true, stream, silent: true }); return; }
      if (settled) {
        disconnect();
        onLost(reasonOf(message.state));
      } else finish({ ok: false, reason: reasonOf(message.state), detail: message.reason });
    });

    if (!startTap()) {
      finish({ ok: false, reason: 'unsupported', detail: '没有 preload 通道（探针窗口就是这样）' });
      return;
    }

    stream.getAudioTracks().forEach(track => {
      track.addEventListener('ended', disconnect, { once: true });
    });
  });
}

/**
 * 给用户看的那句话。
 *
 * 五种原因五句话，因为它们的下一步动作完全不同：
 *   denied      —— 用户得去系统设置里打开一个开关。
 *   silent      —— 流通了但没声音，多半还是同一个开关（只是这次没报错）。
 *   missing     —— 装包出问题，用户自己修不了，别让他去找设置。
 *   unsupported —— 系统版本不支持，说什么都没用。
 *   error       —— 说不清，给一次重试的机会。
 *
 * 措辞里不出现「虚拟声卡」：mac 上根本不需要装那个东西，提它只会让人去搜一个
 * 不存在的下载页。
 */
export function systemAudioHint(reason: TapReason): string {
  // 面板名与开关位置是 2026-12-04 在 macOS 27.2.1 上截图确认过的：
  // 面板标题「录屏与系统录音」，里面分两节——要开的是**上面**「屏幕与系统录音」
  // 那一节里本程序那一行；下面「仅系统录音」两条是给旧版 AudioTap 用的，开了
  // 也抓不到（SCK 要的是屏幕录制那一类授权）。写成「仅系统录音」会把人引错地方。
  if (reason === 'denied') {
    return '请在「系统设置 → 隐私与安全性 → 录屏与系统录音 → 屏幕与系统录音」打开 Raven Ambient，再重启应用。';
  }
  if (reason === 'silent') {
    return '接上了，但还没听到声音。如果播放器正在播放，去「系统设置 → 隐私与安全性 → 录屏与系统录音」的「屏幕与系统录音」一节把本程序的开关打开。';
  }
  if (reason === 'missing') return '安装包里缺少音频抓取程序，重新下载一次安装包可以解决。';
  if (reason === 'unsupported') return '这个系统版本不支持直接抓系统音频。只有歌名，环境音不会自动避让。';
  return '系统音频没接上。关掉再打开这个开关可以重试。';
}
