import { useCallback, useEffect, useEffectEvent, useRef, useState, type CSSProperties } from 'react';
import { Pause, PictureInPicture2, Play, RotateCcw, SkipForward } from 'lucide-react';
import {
  clock,
  applyFocusSettings,
  focusDuration,
  elapsedFraction,
  focusMinutes,
  focusPresets,
  focusStats,
  initialFocusState,
  pauseFocus,
  phaseNames,
  remainingFocus,
  resetFocus,
  sanitizeFocusHistory,
  sanitizeFocusSettings,
  skipFocus,
  startFocus,
  tickFocus,
  type FocusRecord,
  type FocusSettings,
  type FocusState,
} from './focus';
import { getText, setText } from './store.ts';
import { listenFocusCommand, publishFocus, requestMiniFocus } from './focus-bridge';
import { useMiniDisc, type DiscSource } from './use-mini-disc';

const SETTINGS_KEY = 'raven-focus-settings-v1';
const HISTORY_KEY = 'raven-focus-history-v1';
const BASE_TITLE = 'Raven Ambient · 唱片柜';

/**
 * 读一份本地存档。解析失败就退回 fallback —— 存档是上一个人写的，
 * 里面可能是不受这个版本控制的内容（旧版本字段、手改过的 JSON）。
 */
function readStore<T>(key: string, fallback: T): T {
  try {
    const raw = getText(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** 写一份本地存档。写失败只丢持久化，不让计时中断——番茄钟正在跑，报错也没意义。 */
function writeStore(key: string, value: unknown) {
  try {
    setText(key, JSON.stringify(value));
  } catch {
    // 存储写满时只丢持久化，不让计时中断。
  }
}

function loadSettings(): FocusSettings {
  return sanitizeFocusSettings(readStore<unknown>(SETTINGS_KEY, null));
}

function loadHistory(): FocusRecord[] {
  return sanitizeFocusHistory(readStore<unknown>(HISTORY_KEY, []));
}

/** 三声上行铃：比环境音明显，但仍是轻铃，不刺耳。
 */
function ringChime() {
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const start = ctx.currentTime;
    ([
      [784, 0],
      [1046.5, 0.22],
      [1318.5, 0.44],
    ] as const).forEach(([frequency, delay]) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0, start + delay);
      gain.gain.linearRampToValueAtTime(0.16, start + delay + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + delay + 0.7);
      oscillator.connect(gain).connect(ctx.destination);
      oscillator.start(start + delay);
      oscillator.stop(start + delay + 0.75);
    });
    window.setTimeout(() => void ctx.close().catch(() => undefined), 1800);
  } catch {
    // 没有音频上下文就不响，计时照常。
  }
}

function FineDial({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (next: number) => void;
}) {
  return (
    <label className="slider-field">
      <span>
        {label}
        <output>
          {value}
          {unit}
        </output>
      </span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        style={{ '--fill': `${((value - min) / (max - min)) * 100}%` } as CSSProperties}
      />
    </label>
  );
}

export type FocusRoomProps = {
  /** 专注视图不可见时继续计时，把空格留给当前页面。 */
  active: boolean;
  playing: boolean;
  hasSelection: boolean;
  onPlaySelection: () => void;
  onNotice: (text: string) => void;
  /** 现在在放的那张碟，桌面小窗的计时圈里转的就是它。没有音乐时为 null。 */
  disc: DiscSource | null;
  /** 小窗上的上一曲/下一曲。外部音乐模式下转给对方的播放器。 */
  onPrev: () => void;
  onNext: () => void;
  /** 有没有歌可切，决定小窗上那两个按钮要不要置灰。 */
  canSkip: boolean;
};

export default function FocusRoom({ active, playing, hasSelection, onPlaySelection, onNotice, disc, onPrev, onNext, canSkip }: FocusRoomProps) {
  const [settings, setSettings] = useState<FocusSettings>(loadSettings);
  const [records, setRecords] = useState<FocusRecord[]>(loadHistory);
  const [state, setState] = useState<FocusState>(() => initialFocusState(loadSettings()));
  const [now, setNow] = useState(() => Date.now());
  const finishing = useRef(false);
  /**
   * 「清空专注记录」要按两下。第一下只是把按钮变红（照 `src/App.tsx` 的
   * `removeFromCabinet` 那套做，删唱片与删记录都是不可逆、且没别处能找回来：
   * 这份历史只活在 localStorage 里，没有备份通道）。
   */
  const [confirming, setConfirming] = useState(false);
  const confirmTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(confirmTimer.current), []);

  const total = focusDuration(state, settings);
  const remaining = remainingFocus(state, now);
  const fraction = elapsedFraction(state, settings, now);
  const stats = focusStats(records, now);
  const roundsBeforeLong = state.session?.roundsBeforeLong ?? settings.roundsBeforeLong;
  const miniDisc = useMiniDisc(disc);

  // 把计时状态交给桌面的小窗口。规则是：只要开始过（或者暂停着没走完）就显示，
  // 彻底重置回初始状态之后就收起来——那时桌面上留一个 25:00 的框没有意义。
  useEffect(() => {
    const hasBegun = Boolean(state.session) || state.running || remaining < total;
    publishFocus({
      phase: state.phase,
      running: state.running,
      remaining: Math.max(0, remaining),
      total: Math.max(1, total),
      rounds: state.rounds,
      roundsBeforeLong,
      visible: hasBegun,
      canSkip,
      disc: miniDisc,
    });
  }, [state, remaining, total, roundsBeforeLong, canSkip, miniDisc]);

  useEffect(() => {
    if (!state.running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [state.running]);

  useEffect(() => {
    if (!state.running) return;
    const tick = tickFocus(state, settings, now);
    if (!tick.finished || finishing.current) return;
    finishing.current = true;
    setState(tick.state);
    const { record, phase } = tick.finished;
    if (record) {
      const next = [...records, record];
      setRecords(next);
      writeStore(HISTORY_KEY, next);
      onNotice(`这一轮专注完成了。${phaseNames[tick.state.phase]} ${focusMinutes(settings, tick.state.phase)} 分钟。`);
    } else {
      onNotice(`${phaseNames[phase]}结束，回到专注。`);
    }
    if (settings.chime) ringChime();
    finishing.current = false;
  }, [now, state, settings, records, onNotice]);

  // 窗口标题只在「专注视图正在看着、并且计时真的在走」时接管。
  // 这个组件是常驻挂载的（切到别的视图它也在），原来不看 active/running
  // 就无条件写 BASE_TITLE —— 于是任何别处想改标题的地方都会被它顶掉，
  // 而且清空 / 重置之后标题还停在 25:00 的样子。
  useEffect(() => {
    if (!active || !state.running) return;
    document.title = `${clock(remainingFocus(state, now))} · ${phaseNames[state.phase]} · Raven`;
    return () => {
      document.title = BASE_TITLE;
    };
  }, [active, state, now]);

  // startFocus 只在新一轮创建 session，暂停和继续都会沿用同一份。
  // 只在创建时读一次播放状态，用户中途手动停声后，继续计时也不会把声音重新打开。
  const playAtStart = useEffectEvent(() => {
    if (state.running && hasSelection && !playing) onPlaySelection();
  });
  useEffect(() => {
    if (state.phase === 'focus' && state.session) playAtStart();
  }, [state.phase, state.session]);

  const toggle = useCallback(() => {
    const at = Date.now();
    setNow(at);
    setState((current) =>
      current.running ? pauseFocus(current, at) : startFocus(current, settings, at),
    );
  }, [settings]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== ' ' && event.code !== 'Space') return;
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || target?.closest?.('input, textarea, select, button, summary, a[href], [role="button"]')) return;
      if (document.querySelector('dialog[open], .play-card')) return;
      event.preventDefault();
      if (event.repeat) return;
      toggle();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, toggle]);

  // 桌面小窗上的按钮：暂停/继续、跳过。
  // 小窗不认计时逻辑，只把动作丢回来，真正的状态推进还是在这里发生。
  const skip = useCallback(() => {
    const at = Date.now();
    setNow(at);
    setState((current) => skipFocus(current, settings));
  }, [settings]);

  // 上一曲/下一曲直接来自 App，每次状态变化都是新函数。
  // 放进 ref 里转一手，免得 listenFocusCommand 每 200ms 就重新注册一遍。
  const discCommands = useRef({ onPrev, onNext });
  useEffect(() => { discCommands.current = { onPrev, onNext }; }, [onPrev, onNext]);

  useEffect(() => listenFocusCommand((action) => {
    if (action === 'toggle') toggle();
    else if (action === 'skip') skip();
    else if (action === 'prev') discCommands.current.onPrev();
    else if (action === 'next') discCommands.current.onNext();
  }), [toggle, skip]);

    /** 改偏好后立刻生效：已开始的这一轮不受影响（见 applyFocusSettings），未开始的跟着改。 */
  function applySettings(patch: Partial<FocusSettings>) {
    const next = sanitizeFocusSettings({ ...settings, ...patch });
    setSettings(next);
    writeStore(SETTINGS_KEY, next);
    setState((current) => applyFocusSettings(current, next));
  }

  const primaryLabel = state.running ? '暂停' : state.session ? '继续' : state.phase === 'focus' ? '开始专注' : '开始休息';

  return (
    <section className="focus-room" aria-label="专注计时">
      <div className="focus-layout">
        <div className="focus-stage">
          <div className="focus-head">
            <span className="focus-mode">专注</span>
          </div>
          <div className={`focus-dial${state.running ? ' is-running' : ''}${state.phase === 'focus' ? '' : ' is-break'}`}>
            <svg viewBox="0 0 200 200" aria-hidden="true">
              <circle className="focus-track" cx="100" cy="100" r="94" />
              <circle
                className="focus-progress"
                cx="100"
                cy="100"
                r="94"
                strokeDasharray={2 * Math.PI * 94}
                strokeDashoffset={2 * Math.PI * 94 * (1 - fraction)}
              />
            </svg>
            <div className="focus-readout">
              <strong className="focus-time" role="timer" aria-label={`剩余 ${clock(remaining)}`}>
                {clock(remaining)}
              </strong>
              <span className="focus-caption">
                {phaseNames[state.phase]} · {total / 60_000} 分钟
              </span>
            </div>
          </div>
          <div className="focus-actions" onKeyDown={event => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}>
            <button className="primary-button" onClick={toggle}>
              {state.running ? <Pause size={14} /> : <Play size={14} />}
              {primaryLabel}
            </button>
            <button
              className="secondary-button"
              onClick={() => setState((current) => resetFocus(current, settings))}
              aria-label="重置本轮"
            >
              <RotateCcw size={14} />
            </button>
            <button
              className="secondary-button"
              onClick={skip}
              aria-label={`跳过${phaseNames[state.phase]}`}
            >
              <SkipForward size={14} />
            </button>
            {/* 小窗被收起之后从这里找回来。没开始计时就没有小窗，按钮也就没意义。 */}
            <button
              className="secondary-button"
              onClick={requestMiniFocus}
              disabled={!(state.session || state.running || remaining < total)}
              aria-label="在桌面上显示计时小窗"
              title="在桌面上显示计时小窗"
            >
              <PictureInPicture2 size={14} />
            </button>
          </div>
        </div>

        <aside className="focus-notes">
          <div className="focus-numbers">
            <div>
              <strong>{stats.todayCount}</strong>
              <span>完成的番茄</span>
            </div>
            <div>
              <strong>{stats.todayMinutes}</strong>
              <span>专注分钟</span>
            </div>
          </div>
          <p className="focus-line">
            累计 {stats.totalCount} 个番茄 · {stats.totalMinutes} 分钟。
          </p>
          <div className="fine-rule" />
          <h3>这次的节奏</h3>
          <div className="focus-presets">
            {focusPresets.map((preset) => {
              const chosen =
                settings.focusMinutes === preset.focusMinutes && settings.shortBreakMinutes === preset.shortBreakMinutes;
              return (
                <button
                  key={preset.id}
                  className={chosen ? 'chosen' : ''}
                  aria-pressed={chosen}
                  onClick={() =>
                    applySettings({ focusMinutes: preset.focusMinutes, shortBreakMinutes: preset.shortBreakMinutes })
                  }
                >
                  {preset.name}
                </button>
              );
            })}
          </div>
          <FineDial
            label="专注"
            value={settings.focusMinutes}
            min={5}
            max={120}
            step={5}
            unit=" 分钟"
            onChange={(focusMinutes) => applySettings({ focusMinutes })}
          />
          <FineDial
            label="小憩"
            value={settings.shortBreakMinutes}
            min={1}
            max={30}
            step={1}
            unit=" 分钟"
            onChange={(shortBreakMinutes) => applySettings({ shortBreakMinutes })}
          />
          <FineDial
            label="长休息"
            value={settings.longBreakMinutes}
            min={5}
            max={60}
            step={5}
            unit=" 分钟"
            onChange={(longBreakMinutes) => applySettings({ longBreakMinutes })}
          />
          <FineDial
            label="长休息前的轮数"
            value={settings.roundsBeforeLong}
            min={2}
            max={8}
            step={1}
            unit=" 轮"
            onChange={(roundsBeforeLong) => applySettings({ roundsBeforeLong })}
          />
          <label className="focus-switch">
            <span>
              完成时轻响一声
              <small>不打断正在播放的声音</small>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.chime}
              className={`toggle${settings.chime ? ' on' : ''}`}
              aria-label="完成提示音"
              onClick={() => applySettings({ chime: !settings.chime })}
            >
              <span />
            </button>
          </label>
          <button
            className={`text-button focus-clear${confirming ? ' armed' : ''}`}
            disabled={records.length === 0}
            onClick={() => {
              if (!confirming) {
                setConfirming(true);
                window.clearTimeout(confirmTimer.current);
                confirmTimer.current = window.setTimeout(() => setConfirming(false), 2000);
                return;
              }
              window.clearTimeout(confirmTimer.current);
              setConfirming(false);
              setRecords([]);
              writeStore(HISTORY_KEY, []);
            }}
          >
            {confirming ? '再点一下，真的清空' : '清空专注记录'}
          </button>
        </aside>
      </div>
    </section>
  );
}
