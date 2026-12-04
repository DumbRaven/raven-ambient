import { type CSSProperties, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { ImagePlus, LoaderCircle, RotateCcw } from 'lucide-react';
import Slider from './Slider';
import { radioKeyDown } from './radio-keys';
import { formatTime } from './model';
import { trackTransitions, transitionHints, transitionNames, type Cabinet, type TrackTransition } from './records';
import { checkForUpdate, openDownload } from './update-bridge';
import { noCableHint } from './line-in.ts';
import { tapPlatform } from './audio-tap-bridge.ts';
import { nativeAudioPlatform } from './system-audio-bridge.ts';
import { appLabel, type NowPlaying } from './now-playing';
import { lineStatusText } from './line-status';
import type { UpdateReply } from './update-state';

/**
 * 设置面板：空间颜色、音量、外部音乐、换片方式、存储清理、定时休息。
 *
 * 每一项都是「一件具体的事」，所以按组排，不放总说明——用户是来找某一项的，
 * 不是来读目录的。说明文字只在「为什么值得做」这一层出现（比如清理只删封面图）。
 */
export default function SettingsModal({ cabinet, busy, background, lineError, noCable, lineHint, status, nowPlaying, sleepUntil, remaining, imageInput, onChange, onClearBackground, onToggleLineMode, onClearCoverCache, onSetSleep }: {
  cabinet: Cabinet;
  busy: string;
  background: string;
  lineError: string;
  /** 这台机器没装虚拟声卡。与 lineError 互斥：它不占用带「再试一次」的错误块。 */
  noCable: boolean;
  /**
   * mac 那条路上「没接上」的具体原因，已经是一句给用户看的话。
   *
   * 与 noCable / lineError 三选一：mac 上不存在「装没装虚拟声卡」这件事，
   * 四种失败原因（不支持/没权限/缺程序/说不清）也不能压成一个布尔。
   */
  lineHint: string;
  status: { lineInput: number; ducked: boolean; lineLive: boolean };
  /** 当前的媒体会话。只用它的 `app` 告诉用户「正在跟随哪个播放器」。 */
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

  const mac = tapPlatform() === 'darwin';
  // 两个平台现在都走系统自带能力（mac 是 ScreenCaptureKit、Windows 是进程回环），
  // 都不用改系统输出设备；只有回退到虚拟声卡那台机器才该提 CABLE Input。
  const native = nativeAudioPlatform();
  const player = appLabel(nowPlaying.app);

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
        <Slider label="音乐总音量" value={cabinet.musicVolume} onChange={musicVolume => onChange({ musicVolume })} />
      </div>

      <div className="settings-group">
        <h3>外部音乐</h3>
        <p>
          {native && !noCable
            ? (mac
              ? <>打开开关后，第一次要去「系统设置 → 隐私与安全性 → 录屏与系统录音」里，把上面那一节里本程序的开关打开，再退出重开一次。<span>外部音乐会在响起时压低环境音。</span></>
              : <>直接打开下面的开关就好，不用改系统输出，也不用装虚拟声卡。<span>外部音乐会在响起时压低环境音。</span></>)
            : noCable
            ? <>装好之后，把播放器的输出切到 CABLE Input。<span>外部音乐会在响起时压低环境音。</span></>
            : <>把播放器的输出切到 CABLE Input，再打开下面的开关。<span>外部音乐会在响起时压低环境音。</span></>}
        </p>
        <label className="line-mode-toggle">
          <input type="checkbox" checked={cabinet.lineMode} onChange={e => onToggleLineMode(e.target.checked)} />
          <span className="line-mode-switch" aria-hidden="true" />
          <span className="line-mode-copy">
            <b>外部音乐模式</b>
            <small>{cabinet.lineMode ? '音乐来自外部播放器，这里只留环境音' : '关着的时候播放本地唱片'}</small>
          </span>
        </label>
        {cabinet.lineMode && (
          <div className="line-in-meter" aria-label="外部音乐电平">
            <span style={{ '--level': `${Math.round(status.lineInput * 100)}%` } as CSSProperties} />
            <small>
              {lineStatusText({
                player,
    others: nowPlaying.others,
                level: status.lineInput,
                ducked: status.ducked,
                live: status.lineLive,
                error: lineError,
                hint: lineHint,
                cableMissing: noCable,
                cableHint: noCableHint(),
              })}
            </small>
          </div>
        )}
        {cabinet.lineMode && (
          <label className="line-volume">
            <span>外部音乐音量</span>
            <input type="range" min={0} max={100} value={cabinet.lineVolume} aria-label="外部音乐音量" onChange={e => onChange({ lineVolume: Number(e.target.value) })} style={{ '--fill': `${cabinet.lineVolume}%` } as CSSProperties} />
            <small>{cabinet.lineVolume}%</small>
          </label>
        )}
        {lineError && (
          <div className="line-in-error" role="alert">
            <p>{lineError}</p>
            {/* 失败之后没有出路，用户只能关掉设置再开一遍。
                这个按钮就是那条出路：连着上一次失败的原因再试一次。 */}
            <button type="button" className="text-button" disabled={!!busy} onClick={() => onToggleLineMode(true)}>
              <RotateCcw size={12} />
              再试一次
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
        <p>
          换过封面之后，旧的那张还留在本地。<span>清理只删这些不再被引用的封面图，音频和唱片一张都不会动。</span>
        </p>
        <button className="secondary-button full-width" disabled={!!busy} onClick={onClearCoverCache}>
          {busy ? <LoaderCircle size={15} className="loading-spin" /> : <RotateCcw size={15} />}
          {busy || '清理封面缓存'}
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
          在这之后停止全部声音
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
