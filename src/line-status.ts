/**
 * 设置面板里「外部音乐」那一行状态文案。
 *
 * 单独抽出来是因为这段文案同时要回答两件事：
 *   1. 声音有没有进来（电平 / 是不是在退让）；
 *   2. **跟的是哪个播放器**——用户手里可能同时开着几个播放器，界面不写名字，
 *      他没法判断抓到的是不是自己想要的那个（2026-12-04 用户提的问题）。
 *
 * 顺序沿用原来的优先级：有电平先说电平，其次失败原因，最后才是「接上了在等」。
 * 失败原因优先于「没找到」，因为「没装驱动」这种话要盖过「播放器没开」。
 */
export type LineStatusInput = {
  /** `appLabel(nowPlaying.app)` 的结果；空字符串表示系统没报任何播放器。 */
  player: string;
  /** 另外还有谁正在放（已换成显示名）。只在非空时补一句「X 也在放」。 */
  others?: string[];
  /** 当前外部音乐电平，0~1。 */
  level: number;
  ducked: boolean;
  /** 这一路真的接着（`status.lineLive`）。 */
  live: boolean;
  /** 可重试的失败原因，已是一句给用户看的话。 */
  error: string;
  /** mac 那条路的说明（权限没给之类），非空时顶替默认状态。 */
  hint: string;
  /** 这台机器没装虚拟声卡（回退到兜底那条路才会出现）。 */
  cableMissing: boolean;
  /** 没装虚拟声卡时给的建议话术（调用方提供，含平台差异）。 */
  cableHint: string;
};

/** 电平超过这个值才算「真的收到声音」——和避让包络的起跳门限同量级。 */
const AUDIBLE = 0.02;

export function lineStatusText(input: LineStatusInput): string {
  const who = input.player ? `（${input.player}）` : '';
  // 两个播放器同时响的时候，跟谁是一个名字、另一个也不能装作没看见。
  // 只加在后面，不改变前面那几句的判断顺序。
  const also = input.others && input.others.length ? `（${input.others.join('、')} 也在放）` : '';
  if (input.level > AUDIBLE) {
    return input.ducked
      ? `收到外部音乐${who} · 环境音正在退让${also}`
      : `收到外部音乐${who} · 环境音没有退让${also}`;
  }
  if (input.error) return '外部音乐没有接通';
  if (input.hint) return input.hint;
  if (input.cableMissing) return input.cableHint;
  // 没有播放器就直说「没东西在放」。不能判成「断开」——那会让人以为哪儿坏了，
  // 也不能判成「正在跟随」——实测播放器关掉后 `status.lineLive` 还会挂着 true
  // （电平那一路没人主动摘），照 live 说会一直显示「正在跟随，等待声音」。
  if (!input.player) return '没找到正在播放的程序';
  if (!input.live) return '音频来源断开了 · 关掉再打开这个开关可以重连';
  return `正在跟随 ${input.player}，等待声音${also}`;
}
