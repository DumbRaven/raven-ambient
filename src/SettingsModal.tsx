import { type CSSProperties, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { ImagePlus, LoaderCircle, RotateCcw } from 'lucide-react';
import Slider from './Slider';
import { radioKeyDown } from './radio-keys';
import { formatTime } from './model';
import { trackTransitions, transitionHints, transitionNames, type Cabinet, type TrackTransition } from './records';
import { checkForUpdate, openDownload } from './update-bridge';
import type { LineState } from './line-in';
import PlayerVolume from './PlayerVolume';
import { appLabel, type NowPlaying } from './now-playing';
import { lineStatusText } from './line-status';
import type { UpdateReply } from './update-state';

/**
 * 设置面板：空间颜色、音量、外部音乐、换片方式、存储清理、定时休息。
 *
 * 每一项都是「一件具体的事」，所以按组排，不放总说明——用户是来找某一项的，
 * 不是来读目录的。说明文字只在「为什么值得做」这一层出现（比如清理只删封面图）。
 */
export default function SettingsModal({ cabinet, busy, background, line, status, nowPlaying, sleepUntil, remaining, imageInput, onChange, onClearBackground, onToggleLineMode, onClearCoverCache, onSetSleep }: {
  cabinet: Cabinet;
  busy: string;
  background: string;
  line: LineState;
  status: { lineInput: number; ducked: boolean; lineLive: boolean };
  /** 媒体会话和实际输出可能分别到达。 */
  nowPlaying: NowPlaying;
  sleepUntil: number;
  remaining: number;
  imageInput: RefObject<HTMLInputElement | null>;
  onChange: (changes: Partial<Cabinet>) => void;
  onClearBackground: () => void;
  onToggleLineMode: (next: boolean) => void;
  onClearCoverCache: () => void;
  onSetSleep: (raw: string) => void;
}) {
  /**
   * 检查更新的状态。
   *
   * 打开面板就静默查一次（用户不点也能看到结果），点按钮是手动重查。
   * `checking` 与 `note` 都只在**手动**那次置上：静默那次是用户没要求过的动作，
   * 界面先动起来才是噪音。
   *
   * `note` 只记手动那次的结局，因为「已经是最新」与「根本没查」在画面上没有区别——
   * 用户点完必须拿到一句话，否则只能靠按钮抖一下来猜结论。2026-11-18 用户报的
   * 「点击后抖动一下但没看见变化，是不是结果只停留一瞬间」就是这件事：改了按钮
   * 文字又改回来，而 current/unknown 两种结局在旧实现里一个字都不显示。
   */
  const [update, setUpdate] = useState<UpdateReply | null>(null);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<'current' | 'unknown' | null>(null);

  /**
   * 手动那次是否还没回来。
   *
   * 用 ref 而不是读 `checking`：`runCheck` 的依赖必须保持空数组，否则下面那个
   * effect 会跟着 `checking` 翻转重跑，「打开面板查一次」会变成「每次检查都重查一遍」。
   */
  const manualInFlight = useRef(false);

  const runCheck = useCallback(async (manual: boolean) => {
    if (manual) {
      // 重复点击直接吞掉，不做禁用：`button:disabled { opacity: .35 }` 是全局规则，
      // 禁用态等于整个按钮变淡一下，那正是要消掉的抖动。
      if (manualInFlight.current) return;
      manualInFlight.current = true;
      setChecking(true);
      setNote(null);
    }
    const reply = await checkForUpdate();
    setUpdate(reply);
    if (manual) {
      manualInFlight.current = false;
      setChecking(false);
      // newer 有自己的画面（版本号 + 去下载），不需要这行字。
      setNote(reply.result.status === 'newer' ? null : reply.result.status);
    }
  }, []);

  // 静默查一次。空依赖：面板每次打开都是新挂载，这一次就是「打开时查一次」。
  useEffect(() => { void runCheck(false); }, [runCheck]);

  const newer = update?.result.status === 'newer' ? update.result : null;
  const version = update?.current ?? '';

  const app = line.app || nowPlaying.app;
  const player = appLabel(app);
  const activeOutputs = line.others?.map(appLabel).filter(label => label && label !== player);
  const hasStream = line.kind === 'stream';
  const error = line.error || (nowPlaying.metadataError && !line.app ? '播放器识别组件暂时不可用' : '');

  return (
    <>
      <h2 id="modal-title">设置</h2>

      <div className="settings-group">
        <h3>空间的颜色</h3>
        <button className="secondary-button full-width" disabled={!!busy} onClick={() => imageInput.current?.click()}>
          <ImagePlus size={15} />
          {busy || '选择背景照片'}
        </button>
        {background && (
          <button className="text-button" disabled={!!busy} onClick={onClearBackground}>
            <RotateCcw size={12} />
            恢复默认背景
          </button>
        )}
      </div>

      <div className="settings-group">
        <h3>声音的分寸</h3>
        {(!cabinet.lineMode || hasStream) && (
          <Slider label="音乐总音量" value={cabinet.musicVolume} onChange={musicVolume => onChange({ musicVolume })} />
        )}
        {cabinet.lineMode && !hasStream && (
          <Slider label="环境音总音量" value={cabinet.master} onChange={master => onChange({ master })} />
        )}
        <label className="line-mode-toggle">
          <input type="checkbox" checked={cabinet.lineMode} onChange={e => onToggleLineMode(e.target.checked)} />
          <span className="line-mode-switch" aria-hidden="true" />
          <span className="line-mode-copy">
            <b>外部音乐模式</b>
            <small>跟随播放器，音乐响起时压低环境音</small>
          </span>
        </label>
        {cabinet.lineMode && !error && (
          <div className="line-in-meter" aria-label="外部音乐电平">
            <span style={{ '--level': Math.round(status.lineInput * 100) + '%' } as CSSProperties} />
            <small>{line.kind === 'connecting' ? '正在连接…' : lineStatusText({
              player,
              others: activeOutputs?.length ? activeOutputs : nowPlaying.others,
              activeOutputs: !!activeOutputs?.length,
              level: status.lineInput,
              ducked: status.ducked,
              live: status.lineLive,
              hint: line.hint,
            })}</small>
          </div>
        )}
        {cabinet.lineMode && line.kind === 'native' && line.app && <PlayerVolume key={line.app} app={line.app} receiving={line.receiving} />}
        {cabinet.lineMode && hasStream && (
          <Slider label="外部音乐音量" value={cabinet.lineVolume} onChange={lineVolume => onChange({ lineVolume })} />
        )}
        {cabinet.lineMode && error && (
          <div className="line-in-error" role="alert">
            <p>{error}</p>
            <button type="button" className="text-button" disabled={!!busy} onClick={() => onToggleLineMode(true)}>
              <RotateCcw size={12} />再试一次
            </button>
          </div>
        )}
      </div>

      <div className="settings-group">
        <h3>换唱片的方式</h3>
        <div className="transition-options" role="radiogroup" aria-label="换唱片的方式" onKeyDown={radioKeyDown}>
          {trackTransitions.map(value => (
            <button key={value} type="button" role="radio" aria-checked={cabinet.transition === value} className={cabinet.transition === value ? 'selected' : ''} onClick={() => onChange({ transition: value as TrackTransition })}>
              <strong>{transitionNames[value]}</strong>
              <small>{transitionHints[value]}</small>
            </button>
          ))}
        </div>
      </div>

      <div className="settings-group">
        <h3>存储</h3>
        <button className="secondary-button full-width" disabled={!!busy} onClick={onClearCoverCache}>
          {busy ? <LoaderCircle size={15} className="loading-spin" /> : <RotateCcw size={15} />}
          {busy || '清理未使用的封面'}
        </button>
      </div>

      <div className="settings-group">
        <h3>版本</h3>
        {/*
          有新版的画面就是这一组：一句新版本号 + 一个「去下载」。
          没有新版时按钮文字与状态都不变，结论写在按钮下面那行 `.update-note` 里。

          为什么改成了「按钮不动、结果另起一行」（2026-11-18）：
          原来按钮在「检查更新 ↔ 正在检查…」之间换字、还顺手 disabled，而
          `button:disabled { opacity: .35 }` 是全局规则，于是点一下整个按钮淡下去又弹回来——
          用户看到的就是「抖一下」。更要紧的是 `current`（已是最新）与 `unknown`（查不到）
          两种结局在旧实现里一个字都不显示，用户分不清「查完了没事」和「根本没查」。
          换字改成不动字，是因为结果本身要先说清楚；按钮尺寸与透明度全程不变。

          为什么版本号不写在这句里：它是异步拿到的（主进程 app.getVersion()），
          写在这里会让面板打开的头一两秒显示「当前版本 —。」，那是不该有的闪烁。
          版本号放在最底部那行固定文案里，拿到了才出现。
        */}
        {newer ? (
          <>
            <p>新版 {newer.version} 可以下载了。</p>
            <button className="secondary-button full-width" onClick={openDownload}>
              去下载
            </button>
          </>
        ) : (
          <>
            <button className="secondary-button full-width" onClick={() => void runCheck(true)}>
              检查更新
            </button>
            {/* 高度常驻，避免「出现/消失」把下面几组顶下去。 */}
            <p className="update-note" aria-live="polite">
              {checking ? '正在检查…' : note === 'current' ? '已经是最新版本。' : note === 'unknown' ? '没能查到，稍后再试。' : ''}
            </p>
          </>
        )}
      </div>

      <div className="settings-group">
        <h3>定时休息</h3>
        <label className="sleep-select">
          {cabinet.lineMode ? '定时停止环境音' : '定时停止播放'}
          <select aria-label="定时休息" value={sleepUntil ? 'active' : '0'} onChange={e => onSetSleep(e.target.value)}>
            {sleepUntil > 0 && <option value="active">剩余 {formatTime(remaining)}</option>}
            <option value="0">不设定时</option>
            <option value="15">15 分钟</option>
            <option value="30">30 分钟</option>
            <option value="60">60 分钟</option>
            <option value="90">90 分钟</option>
          </select>
        </label>
      </div>

      <p className="import-help">
        你的音频、封面和介绍仅保存在这台设备。
        {/* 版本号由主进程给（app.getVersion()）。没拿到（探针环境没有 preload）时整行不出现，
            不留一个「—」在那——那比没有更让人困惑。 */}
        {version ? <><br />Raven Ambient · {version}</> : null}
      </p>
    </>
  );
}
