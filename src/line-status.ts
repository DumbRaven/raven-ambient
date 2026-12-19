/** 只有媒体会话能确认正在播放，Mac 的输出列表只说明应用在使用音频。 */
export type LineStatusInput = {
  player: string;
  others?: string[];
  activeOutputs?: boolean;
  level: number;
  ducked: boolean;
  live: boolean;
  hint?: string;
};

export function lineStatusText(input: LineStatusInput): string {
  const others = [...new Set(input.others)].slice(0, 3).join('、');
  const also = others ? '（' + others + (input.activeOutputs ? ' 音频活跃）' : ' 也在放）') : '';
  const player = input.player || '外部音乐';
  if (input.live && input.level > 0.02) {
    return player + (input.ducked ? ' · 环境音正在退让' : ' · 正在播放') + also;
  }
  if (input.hint) return input.hint;
  if (!input.player) return '等待播放器' + also;
  if (!input.live) return '音频输入已断开';
  return player + ' · 等待播放' + also;
}
