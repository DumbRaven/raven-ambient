// 相集的票根。打开后整条往下撕，松手确认，再把画面送进当前版式的放映框。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Trash2 } from 'lucide-react';
import { mediaSrc } from './media';
import { folderOf, titleOf } from './media-text';
import {
  pageOf, pagerWindow, slipPage, ticketBars, ticketCode, ticketLayout, ticketNo, ticketSeat,
  ticketShape, ticketShowtime, ticketStamp,
} from './ticket.ts';
import {
  flightOf, flightSelectors, pickFlightRect, seamProgress, shouldTear, slideOf, tearDrop, TEAR_TRIGGER,
} from './ticket-tear.ts';
import { PAPER_FILTER_ID, paperFilterMarkup } from './paper.ts';
import type { MediaItem } from './records';

export const FLY_MS = 400;

/**
 * 视频封面：读元数据之后往后跳一点再画。
 *
 * 只写 preload="metadata" 的话 Chromium 只拿到时长和尺寸，不解第一帧，
 * 票面上就是一块黑。显式 seek 到 0.1 秒才会真的解码出一张画面。
 * 太短的片子退到中点，免得 0.1 秒已经越过末尾。
 */
function VideoThumb({ src, alt }: { src: string; alt: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const seek = () => {
      const span = Number.isFinite(video.duration) ? video.duration : 0;
      const at = span > 0.3 ? 0.1 : span / 2;
      try { video.currentTime = Math.max(0, at); } catch { /* 还没到可以 seek 的状态，等下一次事件 */ }
    };
    if (video.readyState >= 1) seek();
    else video.addEventListener('loadedmetadata', seek, { once: true });
    return () => video.removeEventListener('loadedmetadata', seek);
  }, [src]);
  return <video ref={ref} src={src} aria-label={alt} preload="metadata" muted playsInline />;
}

/**
 * 票根的抬头。
 *
 * 参考图里这个抬头有两种排法：ref-1 / ref-3 是**沿弧线**排的（两端低、中间高，
 * 每个字母朝外微微转开），两端还各有一个花饰；ref-2 / ref-4 / ref-5 是平平的
 * 两行。弧线版本用逐字 span + CSS transform 做——`text` 沿弧不是纯 CSS 能办的，
 * 而 SVG textPath 又要自己算字号，跟 cqw 那套比例对不上。
 *
 * 每个字母的角度与下沉量按二次曲线给：中间那个不转也不沉，越往两端转得越开
 * 沉得越多。数字序列写在 CSS 的 nth-child 里，这组件只负责拆字。
 */
function TicketMark({ arc = false }: { arc?: boolean }) {
  const text = 'CINEMA TICKET';
  if (!arc) return <span className="ticket-mark">CINEMA TICKET</span>;
  return (
    <span className="ticket-mark ticket-mark-arc" aria-label={text}>
      {[...text].map((char, index) => (
        <span key={index}>{char === ' ' ? '\u00a0' : char}</span>
      ))}
    </span>
  );
}

/** 条码。宽度百分比由 ticketBars 算好，这里只负责排。 */
function Barcode({ id }: { id: string }) {
  return (
    <span className="ticket-bars" aria-hidden="true">
      {ticketBars(id).map((width, index) => (
        <i key={index} style={{ flexGrow: width }} />
      ))}
    </span>
  );
}

/**
 * 票面文字那半边。列表与浮层共用，免得两处排版漂开。
 *
 * 四种骨架照用户给的六张参考图归纳（见 `src/ticket.ts` 的 `TicketLayout`）。
 * 版式由文件 id 定死，不是每次渲染随机的——翻页回来票面变了，一眼就假。
 */
function TicketFace({ item, index }: { item: MediaItem; index: number }) {
  // 座位与行号是真的：本页第几张、第几页（见 ticketSeat 的注释）。
  const seat = ticketSeat(index);
  // 日期与时间也印真的：文件的修改时间（扫描时带上来）。老库里没有 mtime
  // 的条目会回落到 id 散列，不会出现 1970 年。
  const show = ticketShowtime(item.id, item.mtime);
  const stamp = ticketStamp(item.id, item.mtime);
  const layout = ticketLayout(item.id);
  const code = ticketCode(item.kind, index);
  // 来源也是真的：壁纸库用作品目录，普通文件用它所在的文件夹。
  // 拿不到目录时退回一句兜底，不让票根上「FROM」后面空着。
  const folder = item.source ? folderOf(item.source) : folderOf(item.path);
  const venue = folder || 'LOCAL LIBRARY';
  // 悬停提示用**原始文件名**（带扩展名），而票面正文用 titleOf（去扩展名）——
  // 两处故意不一致：票面上要好看，悬停是用户想知道「这到底是哪个文件」的时候，
  // `.mp4` 还是 `.webm` 正好是那一刻唯一有用的信息。同名一串时靠它才分得清。
  const name = <b className="ticket-name" title={item.name}>{titleOf(item)}</b>;
  const barcode = <Barcode id={item.id} />;

  if (layout === 'arc') {
    return (
      <span className="ticket-panel" data-layout="arc">
        <span className="ticket-mark">CINEMA TICKET</span>
        <span className="ticket-admit">★ ADMIT ONE ★</span>
        {name}
        <span className="ticket-split">
          <span><span className="ticket-label">DATE</span><span className="ticket-value">{stamp.date}</span></span>
          <span><span className="ticket-label">TIME</span><span className="ticket-value">{stamp.time}</span></span>
        </span>
        <span className="ticket-box">
          <span className="ticket-label">SEAT</span>
          <span className="ticket-value">{seat.place}</span>
        </span>
        <span className="ticket-no">{ticketNo(index)}</span>
        {barcode}
      </span>
    );
  }

  if (layout === 'stack') {
    return (
      <span className="ticket-panel" data-layout="stack">
        <span className="ticket-mark">CINEMA TICKET</span>
        <span className="ticket-admit">★ ADMIT ONE ★</span>
        {name}
        <span className="ticket-stack">
          <span><span className="ticket-label">DATE</span><span className="ticket-value">{stamp.date}</span></span>
          <span><span className="ticket-label">TIME</span><span className="ticket-value">{stamp.time}</span></span>
          <span><span className="ticket-label">PAGE</span><span className="ticket-value">{seat.page}</span></span>
        </span>
        <span className="ticket-code">{code}</span>
        {barcode}
        <span className="ticket-venue">{venue}</span>
      </span>
    );
  }

  if (layout === 'editorial') {
    return (
      <span className="ticket-panel" data-layout="editorial">
        <span className="ticket-mark">THE ART OF LIGHT &amp; COLOR</span>
        {name}
        <span className="ticket-admit">★ ADMIT ONE ★</span>
        <span className="ticket-fine">{stamp.fine}</span>
        <span className="ticket-no">{ticketNo(index)}</span>
        {barcode}
        <span className="ticket-venue">{venue}</span>
      </span>
    );
  }

  // classic 照 ref-1 那张排：拱形抬头、ADMIT ONE、规则线、两三行大衬线片名、
  // 制片两行、规则线、DATE / TIME 各占一行、规则线、SEAT 与 ROW 同一行
  // 分列左右、规则线、砖红票号、条码。参考图上每一段之间都有那道细线，
  // 少了它整块会糊成一片字。
  return (
    <span className="ticket-panel" data-layout="classic">
      <TicketMark arc />
      <span className="ticket-admit">★ ADMIT ONE ★</span>
      <span className="ticket-rule" />
      {name}
      <span className="ticket-credit">FROM</span>
      <span className="ticket-credit">{venue}</span>
      <span className="ticket-rule" />
      <span className="ticket-lines">
        <span>{show.date}</span>
        <span>{show.time}</span>
      </span>
      <span className="ticket-rule" />
      <span className="ticket-fields">
        <span>{seat.seat}</span>
        <span>{seat.row}</span>
      </span>
      <span className="ticket-rule" />
      <span className="ticket-no">{ticketNo(index)}</span>
      {barcode}
    </span>
  );
}

/** 画面那半边。齿孔由 CSS 的遮罩挖出来。 */
function TicketShot({ item, playing }: { item: MediaItem; playing: boolean }) {
  return (
    <span className="ticket-shot">
      {!playing ? null : item.kind === 'image' ? (
        <img src={mediaSrc(item)} alt="" loading="lazy" decoding="async" />
      ) : (
        <VideoThumb src={mediaSrc(item)} alt="" />
      )}
    </span>
  );
}

function Ticket({
  item, index, playing, picked, onOpen, onForget, confirming,
}: {
  item: MediaItem;
  /** 它在整张列表里的位次——票号印的是这个，不是这一页里的第几张。 */
  index: number;
  playing: boolean;
  picked: boolean;
  onOpen: (trigger: HTMLElement) => void;
  /** 移出这一条。要两次点击才真的删（`confirming` 为 true 时是第二次）。 */
  onForget: () => void;
  confirming: boolean;
}) {
  return (
    <li data-id={item.id}>
      {/* 删除按钮是票根的**兄弟**，不能塞进去：外面那个按钮整块就是「点开这张」，
          嵌套 button 既是无效 HTML，也会让点击先被外层吃掉。
          定位交给 CSS（绝对定位到票根右上角，悬停或键盘聚焦时出现）。 */}
      <button
        className={`ticket-remove ${confirming ? 'armed' : ''}`}
        aria-label={confirming ? `确认移出 ${titleOf(item)}` : `移出 ${titleOf(item)}`}
        onClick={onForget}
      >
        {confirming ? <Check size={12} /> : <Trash2 size={12} />}
      </button>
      <button
        className={`ticket ${picked ? 'is-current' : ''}`}
        data-kind={item.kind}
        data-shape={ticketShape(item.id)}
        onClick={event => onOpen(event.currentTarget)}
        aria-pressed={picked}
        aria-label={`放映 ${titleOf(item)}`}
      >
        <TicketShot item={item} playing={playing} />
        <TicketFace item={item} index={index} />
      </button>
    </li>
  );
}

type Phase = 'idle' | 'cutting' | 'flying';

type TicketDrag = {
  id: number;
  startY: number;
  height: number;
  lastY: number;
  lastTime: number;
  velocity: number;
};

function rectOf(element: Element) {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, w: width, h: height };
}

function finishEntrance(element: Element | null | undefined, name: string) {
  const entrance = element?.getAnimations().find(animation =>
    animation instanceof CSSAnimation && animation.animationName === name,
  );
  if (entrance?.playState === 'running') entrance.finish();
}

function TicketStage({
  item, index, template, onClose, onDone, onForget, confirming,
}: {
  item: MediaItem;
  index: number;
  /** 当前版式。落点按它选：拼贴的画面只占屏幕左上角一块，和相集不是同一个矩形。 */
  template: string;
  onClose: () => void;
  onDone: (id: string) => void;
  /** 移出这一条。浮层里也放一个：这张票已经放大了，比列表里好点得多。 */
  onForget: () => void;
  confirming: boolean;
}) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [holding, setHolding] = useState(false);
  const [tearable, setTearable] = useState(false);
  const drag = useRef<TicketDrag | null>(null);
  const liftRef = useRef<HTMLDivElement>(null);
  const shotRef = useRef<HTMLSpanElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLSpanElement>(null);

  // 连续位移直接交给 CSS，只有跨过确认线才需要 React 更新票面状态。
  const paint = useCallback((dy: number, height: number) => {
    const lift = liftRef.current;
    if (!lift) return;
    lift.style.setProperty('--drop', `${tearDrop(dy)}px`);
    lift.style.setProperty('--ticket-seam', String(seamProgress(dy, height)));
    setTearable(shouldTear(dy, height));
  }, []);

  const cancelDrag = useCallback(() => {
    const state = drag.current;
    if (!state) return;
    drag.current = null;
    setHolding(false);
    paint(0, state.height);
  }, [paint]);

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
    window.addEventListener('blur', cancelDrag);
    return () => window.removeEventListener('blur', cancelDrag);
  }, [cancelDrag]);

  // styles.css 在减少动态效果时会完全禁用动画，切换偏好也会打断 animationend。
  useLayoutEffect(() => {
    if (phase === 'idle') return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const finish = () => { if (reduced.matches) onDone(item.id); };
    finish();
    reduced.addEventListener('change', finish);
    return () => reduced.removeEventListener('change', finish);
  }, [phase, item.id, onDone]);

  function fly() {
    const room = stageRef.current?.closest('.media-room');
    const screen = room?.querySelector('.theater-screen');
    const shot = shotRef.current;
    const lift = liftRef.current;
    if (!room || !screen || !shot || !lift) { onDone(item.id); return; }

    const bounds = rectOf(screen);
    const candidates = flightSelectors(template).map(selector => {
      const element = room.querySelector(selector);
      return element && { element, rect: rectOf(element) };
    });
    const to = pickFlightRect(candidates.map(candidate => candidate?.rect), bounds);
    const flight = flightOf(rectOf(shot), to);
    lift.style.setProperty('--fly-x', `${flight.dx}px`);
    lift.style.setProperty('--fly-y', `${flight.dy}px`);
    lift.style.setProperty('--fly-scale', String(flight.scale));
    lift.style.setProperty('--fly-scale-y', String(flight.scaleY));
    // 拼贴的左上角由画面块的 SVG 遮罩决定；铺满的版式沿用幕布圆角。
    const media = candidates.find(candidate => candidate && candidate.rect.w > 0 && candidate.rect.h > 0);
    const target = template === 'collage' && to !== bounds && media ? media.element : screen;
    const shape = getComputedStyle(target);
    lift.style.setProperty('--fly-mask', shape.maskImage);
    lift.style.setProperty('--fly-radius', shape.borderRadius);
    setPhase('flying');
  }

  function detach(drop = 0, velocity = 0, pause = 0) {
    const lift = liftRef.current;
    if (!lift || phase !== 'idle') return;
    finishEntrance(lift, 'ticket-lift-up');
    // 从相册下方打开时，先让幕布回到视口，再量它在当前版式里的位置。
    const screen = stageRef.current?.closest('.media-room')?.querySelector('.theater-screen');
    screen?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    const slide = slideOf(drop, lift.getBoundingClientRect().top, window.innerHeight, velocity, pause);
    lift.style.setProperty('--drop', `${drop}px`);
    lift.style.setProperty('--ticket-seam', '1');
    lift.style.setProperty('--slide-end', `${slide.end}px`);
    lift.style.setProperty('--slide-time', `${slide.duration}ms`);
    lift.style.setProperty('--slide-easing', slide.easing);
    setTearable(true);
    setPhase('cutting');
  }

  function down(event: React.PointerEvent<HTMLSpanElement>) {
    const lift = liftRef.current;
    if (!lift || phase !== 'idle' || drag.current || event.button !== 0) return;
    event.preventDefault();
    // 入场尚未结束就按下时，先固定几何尺寸。回弹中重抓从当前纸面接手。
    finishEntrance(lift, 'ticket-lift-up');
    const panel = event.currentTarget.getBoundingClientRect();
    const offset = tearDrop(panel.top - lift.getBoundingClientRect().top);
    drag.current = {
      id: event.pointerId, startY: event.clientY - offset, height: panel.height,
      lastY: event.clientY, lastTime: event.timeStamp, velocity: 0,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 合成指针或已抬起的指针可能无法捕获，面板自己的事件仍可处理。
    }
    setHolding(true);
    paint(offset, panel.height);
  }

  function move(event: React.PointerEvent) {
    const state = drag.current;
    if (!state || state.id !== event.pointerId || state.lastY === event.clientY) return;
    const elapsed = event.timeStamp - state.lastTime;
    if (elapsed > 0) state.velocity = (event.clientY - state.lastY) / elapsed;
    state.lastY = event.clientY;
    state.lastTime = event.timeStamp;
    paint(event.clientY - state.startY, state.height);
  }

  function up(event: React.PointerEvent) {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    const dy = tearDrop(event.clientY - state.startY);
    if (!shouldTear(dy, state.height)) {
      cancelDrag();
      return;
    }
    drag.current = null;
    setHolding(false);
    detach(dy, state.velocity, event.timeStamp - state.lastTime);
  }

  function cancelPointer(event: React.PointerEvent) {
    if (drag.current?.id === event.pointerId) cancelDrag();
  }

  const style = {
    '--tear-trigger': TEAR_TRIGGER,
    '--fly-time': `${FLY_MS}ms`,
  } as React.CSSProperties;

  return (
    <div
      className="ticket-stage"
      data-phase={phase}
      ref={stageRef}
      style={style}
      onClick={event => { if (event.target === stageRef.current) onClose(); }}
      onDragStart={event => event.preventDefault()}
    >
      {/* 浮层里的「移出」挂在整块遮罩上，不贴票根：票根在这里是要按住往下撕的，
          贴一个小按钮上去会被拖拽手势吃进来。放大了的这张最好点，所以这里给文字。 */}
      <button
        className={`ticket-remove ${confirming ? 'armed' : ''}`}
        aria-label={confirming ? `确认移出 ${titleOf(item)}` : `移出 ${titleOf(item)}`}
        onClick={onForget}
        disabled={phase !== 'idle'}
      >
        {confirming ? <Check size={13} /> : <Trash2 size={13} />}
        {confirming ? '再点一次移出' : '移出'}
      </button>
      <div
        className="ticket-lift"
        ref={liftRef}
        data-shape={ticketShape(item.id)}
        data-holding={holding ? 'true' : 'false'}
        data-tearable={tearable ? 'true' : 'false'}
      >
        <span
          className="ticket-lift-shot"
          ref={shotRef}
          onAnimationEnd={event => {
            if (event.animationName === 'ticket-fly' && phase === 'flying') onDone(item.id);
          }}
        >
          <TicketShot item={item} playing />
        </span>
        <span
          className="ticket-lift-panel"
          ref={panelRef}
          /* 键盘进得来：拖拽是鼠标/触屏的手势，键盘要的是「按一下就等于撕开」。
             role=button + tabIndex 是这里唯一诚实的表达——屏幕阅读器读到的
             「放映 X」与按下去发生的事完全一致。 */
          role="button"
          tabIndex={phase === 'idle' ? 0 : -1}
          aria-label={`撕开票根，放映 ${titleOf(item)}`}
          aria-disabled={phase !== 'idle'}
          onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            // 空格默认会滚页面；Enter 在某些容器上会触发点按。两条都要拦。
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && !drag.current) detach();
          }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={cancelPointer}
          onLostPointerCapture={cancelPointer}
          onAnimationEnd={event => {
            if (event.animationName === 'ticket-slide' && phase === 'cutting') fly();
          }}
        >
          {/* 一份票面，整体往下走。不再裁成两段：拆开之后就必然要处理
              「两段谁压谁」「裁完再挪会不会错位」这些问题，而用户要的只是
              一条票根直上直下地滑走（m01988）。同一张票、同一套纸色纸纹。 */}
          <span className="ticket-face" aria-hidden="true">
            <TicketFace item={item} index={index} />
          </span>
        </span>
        {phase === 'idle' && !holding && <span className="ticket-tip">下拉票根 · 回车放映</span>}
      </div>
    </div>
  );
}

type Props = {
  items: MediaItem[];
  /** 这一页现在是不是显示着。隐藏时不挂 <video>，免得几十个同时去读文件头。 */
  active: boolean;
  /** 已经进过视口的条目 id。票面图只给这批挂真实元素。 */
  seen: Set<string>;
  /** 播放台上那一件的 id。 */
  currentId: string;
  /** 网格宿主，MediaRoom 在上面挂 IntersectionObserver。 */
  listRef: React.RefObject<HTMLUListElement | null>;
  /** 当前版式。撕完飞向哪儿由它决定（拼贴与相集的画面块不是同一个矩形）。 */
  template: string;
  /**
   * 翻到第几页了。
   *
   * 页号存在外面（MediaRoom），因为它的视口观察器要拿页号当依赖重挂 ——
   * 不重挂的话新一页的 li 没人观察，六张票的封面会一直是空的。
   */
  page: number;
  onPage: (index: number) => void;
  onPick: (id: string) => void;
  /** 移出这一条（只动收藏，不删磁盘文件）。 */
  onForget: (id: string) => void;
};

export default function MediaTickets({ items, active, seen, currentId, listRef, template, page, onPage, onPick, onForget }: Props) {
  const [openId, setOpenId] = useState('');
  /**
   * 哪一张正在「等你确认移出」。
   *
   * 删除是两步的（第一次点亮成勾，第二次才真删），理由和唱片柜那边一致
   * （`src/RecordNotes.tsx:52`）：一张票根上点一下就永久消失，误触概率太高。
   * 只存一个 id 而不是 Set：同一时刻只会有一张在等确认，点另一张就把这张收起。
   */
  const [forgetId, setForgetId] = useState('');
  // 关掉浮层之后把焦点还给「打开它的那张票」。不还的话焦点落到 <body>，
  // 键盘用户得从头 Tab 一遍才能继续挑下一张。
  const opener = useRef<HTMLElement | null>(null);
  const landed = useRef('');

  const close = useCallback(() => { setOpenId(''); }, []);

  // 画面已贴进框里。只收掉这次换片附带的淡入，避免刚落稳又闪回底色。
  useLayoutEffect(() => {
    if (!landed.current) return;
    if (landed.current === currentId) {
      const room = listRef.current?.closest('.media-room');
      finishEntrance(room?.querySelector('.theater-screen .tpl-media'), 'tpl-media-in');
    }
    landed.current = '';
  }, [currentId, listRef, openId]);

  /**
   * 关掉浮层之后把焦点还给「打开它的那张票」。不还的话焦点落到 <body>，
   * 键盘用户得从头 Tab 一遍才能继续挑下一张。
   *
   * 为什么必须放在 effect 里而不是 close() 里直接 focus()：close() 先
   * setOpenId('')，那一刻 React 还没提交这次更新，<ul>/<nav> 上的 inert
   * 仍然挂着，而 Chromium 对 inert 子树直接忽略 focus()——焦点会掉到
   * <body>，opener 又被清成 null，连重试的机会都没有。
   * 放进 effect 里就是等这次提交完成、inert 已经摘掉之后再聚焦。
   *
   * onDone（撕开之后换片放映）走的是另一条路：它把 opener 置 null 再关，
   * 所以这个 effect 看到 null 会早退，不会把焦点抢回一张已经被撕掉的票。
   */
  useEffect(() => {
    if (openId) return;
    const target = opener.current;
    if (!target) return;
    opener.current = null;
    target.focus();
  }, [openId]);

  // 纸纹滤镜只需要一份，抹在整个列表与浮层的票根上（CSS 里 filter: url(#id)）。
  // 插在 <body> 上而不是某个票根里：被 mask 裁过的容器里引用滤镜，
  // Chromium 会判它失效、静默退回 none——大理石那轮就是这么空转的。
  useEffect(() => {
    if (document.getElementById(PAPER_FILTER_ID)) return;
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('data-tpl-paper', '');
    host.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    host.innerHTML = paperFilterMarkup();
    document.body.appendChild(host);
  }, []);
  const pageInfo = pageOf(items.length, page);
  const slips = slipPage(items, pageInfo.index);
  const opened = active && openId ? items.find(item => item.id === openId) : undefined;
  const openedIndex = opened ? items.findIndex(item => item.id === opened.id) : 0;

  /**
   * 点了移出按钮。第一次只是「上膛」，第二次才真的删。
   *
   * 上膛状态放在这里而不是每一张票里：一张票只会同时出现在列表或浮层之一，
   * 但两处都要读同一个状态，放进来才不用往两层各传一遍。
   * 删完之后把上膛清掉——不清的话，删掉的那条 id 会留着，如果下次碰巧
   * 又有一条同 id 的（重新扫描把同一个文件扫回来），它一出现就是待确认态。
   */
  const forget = useCallback((id: string) => {
    if (forgetId !== id) { setForgetId(id); return; }
    setForgetId('');
    // 正在浮层里看着这一张：删完它就不存在了，浮层必须一起关掉，
    // 否则 `opened` 变成 undefined，下面渲染会拿到空值。
    if (openId === id) { opener.current = null; close(); }
    onForget(id);
  }, [forgetId, openId, close, onForget]);

  // 筛选切到「视频」之后条目数会变，停在越界的页码上会看到一页空白。
  useEffect(() => {
    const safe = pageOf(items.length, page).index;
    if (safe !== page) onPage(safe);
  }, [items.length, page, onPage]);

  useEffect(() => {
    if (!openId) return;
    if (!active) { close(); return; }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { close(); return; }
      if (event.key !== 'Tab') return;
      // 焦点陷阱。`.ticket-stage` 是 position:fixed inset:0 的全屏遮罩，但页面
      // 里别的东西（媒体来源那一排「重新扫描」「移出」、添加按钮、放映控制键）
      // 并没有被 inert —— 浮层开着时按 Tab 走到底，焦点会跑进被遮罩盖住的按钮里，
      // 画面上看不见焦点在哪，回车却会真的触发它（最坏是「移出壁纸库」）。
      // 只把那一片整体 inert 是不行的：遮罩与它在同一层 DOM，动它就要重排。
      // 所以在这里把 Tab 圈回浮层内部，代价最小。
      const stage = document.querySelector('.ticket-stage');
      if (!stage) return;
      const focusable = Array.from(
        stage.querySelectorAll<HTMLElement>('button, [href], [tabindex]:not([tabindex="-1"])'),
      ).filter(element => !element.hasAttribute('disabled'));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const current = document.activeElement;
      if (!stage.contains(current)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && current === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openId, active, close]);

  return (
    <>
      {/* 浮层开着的时候，下面这一整片（票格 + 分页）都不该再被 Tab 到。
          inert 同时挡住焦点与点击穿透，比一个个 aria-hidden 可靠。
          注意必须挂在 <ul> 与 <nav> 各自身上：套一层 div 会改变
          .ticket-grid 与 .ticket-pager 的网格上下文。 */}
      <ul className="ticket-grid" ref={listRef} inert={opened ? true : undefined}>
        {slips.map((item, offset) => (
          <Ticket
            key={item.id}
            item={item}
            index={pageInfo.from + offset}
            playing={active && seen.has(item.id)}
            picked={currentId === item.id}
            onOpen={trigger => {
              opener.current = trigger;
              setOpenId(item.id);
            }}
            onForget={() => forget(item.id)}
            confirming={forgetId === item.id}
          />
        ))}
      </ul>
      {pageInfo.pages > 1 && (
        <nav className="ticket-pager" aria-label="票根分页" inert={opened ? true : undefined}>
          <button
            className="pager-arrow"
            aria-label="上一页"
            disabled={pageInfo.index === 0}
            onClick={() => onPage(pageOf(items.length, pageInfo.index - 1).index)}
          >
            <ChevronLeft size={13} />
          </button>
          <div className="pager-numbers" data-pages={pageInfo.pages}>
            {pagerWindow(pageInfo.index, items.length).map(index => (
              <button
                key={index}
                className={index === pageInfo.index ? 'active' : ''}
                aria-label={`第 ${index + 1} 页`}
                aria-current={index === pageInfo.index ? 'page' : undefined}
                onClick={() => onPage(pageOf(items.length, index).index)}
              >
                {String(index + 1).padStart(2, '0')}
              </button>
            ))}
          </div>
          <button
            className="pager-arrow"
            aria-label="下一页"
            disabled={pageInfo.index === pageInfo.pages - 1}
            onClick={() => onPage(pageOf(items.length, pageInfo.index + 1).index)}
          >
            <ChevronRight size={13} />
          </button>
        </nav>
      )}
      {opened && (
        <TicketStage
          key={opened.id}
          item={opened}
          index={openedIndex}
          template={template}
          onClose={close}
          onDone={id => {
            landed.current = id;
            opener.current = null;
            close();
            onPick(id);
          }}
          onForget={() => forget(opened.id)}
          confirming={forgetId === opened.id}
        />
      )}
    </>
  );
}
