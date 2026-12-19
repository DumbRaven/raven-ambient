// 票根整条跟手往下，沿齿孔松开。松手确认后，画面再贴进当前版式的放映框。

/**
 * 画面占整张票的宽度比例。
 *
 * 0.709 是从 ref-1 上量出来的：整票横跨 x 87..1185（1098px），画面到撕线
 * 是 x 866（779px）。早先记的 0.692 是照另一张图量的，偏窄了 1.7 个点。
 */
export const SHOT_SHARE = 0.709;

/** 早期参考票比例，仅用于素材比对。实际票面由 gallery.css 控制。 */
export const TICKET_ASPECT = 1098 / 562;

/**
 * 拖多远算撕开。
 *
 * 0.42 是拿手感定的：票根本身只有整张票三成宽，往下拖到接近自身高度
 * 一半的时候，视觉上那条缝已经明显裂开了。再高就要求人拖得太多，
 * 再低会变成「轻轻一碰就没了」——那不如直接点击。
 */
export const TEAR_TRIGGER = 0.42;

/**
 * 拖拽位移换算成 0~1 的撕开进度。
 *
 * `dy` 是**往下**拖了多少像素（旧版是往上，2026-11-16 跟着撕法一起翻了）。
 * 分母用面板高度：整条票根走满一整个面板高就完全脱离原位。
 */
export function tearProgress(dy: number, panelHeight: number): number {
  if (!Number.isFinite(dy) || dy <= 0 || !Number.isFinite(panelHeight) || panelHeight <= 0) return 0;
  return Math.min(1, dy / panelHeight);
}

/** 缝从上往下松开；到确认距离时刚好松到最后一孔，票根仍然跟手。 */
export function seamProgress(dy: number, panelHeight: number): number {
  return tearProgress(dy, panelHeight * TEAR_TRIGGER);
}

/** 松手时是否算撕开。 */
export function shouldTear(dy: number, panelHeight: number): boolean {
  return seamProgress(dy, panelHeight) === 1;
}

/**
 * 手往下拖了多少像素。
 *
 * 撕法是「直上直下」（用户 m01988：「这个撕票根有这么复杂吗，是不是你想错了，
 * 我要的就是直上直下就行了」）：整条票根**整体往下平移**，不裁开、不分两段。
 * 前面一版把它做成「裂口 + 上段跟着手走、下段原地不动」，那是把简单动作拆成了
 * 两套坐标系，落在屏幕上反而是「票根上半截凭空消失」——用户看到的不是撕，
 * 是东西没了。
 *
 * **不做缓动**：手往下拉多少，纸就下去多少。旧版那套 `tearEase` 的
 * 1.6 次幂是给「折痕跟上手」用的，用在直接拖拽上只会读成「纸不跟手」。
 *
 * 只认正数：往上推不倒退（已经滑走的票根不会自己长回来）。
 */
export function tearDrop(dy: number): number {
  return Number.isFinite(dy) && dy > 0 ? dy : 0;
}

/** 票根上沿要走到视口下方。手速用 px/ms，停住再松手时消掉之前的惯性。 */
export function slideOf(drop: number, top: number, viewportHeight: number, velocity: number, pause: number) {
  const end = Math.max(drop, viewportHeight - top + 24);
  const remaining = end - drop;
  const speed = Math.min(3, tearDrop(velocity)) * Math.max(0, 1 - tearDrop(pause) / 90);
  const duration = Math.round(Math.min(240, Math.max(100, 116 + remaining * 0.22 - speed * 22)));
  // 贝塞尔曲线的初速度 = (y1 / x1) × 剩余路程 / 时长。尾程很短时限制斜率。
  const y1 = Math.min(0.46, 0.32 * speed * duration / Math.max(1, remaining));
  return { end, duration, easing: `cubic-bezier(0.32, ${y1}, 0.68, 0.54)` };
}

export type FlightRect = { x: number; y: number; w: number; h: number };

/** 左上角只受平移影响。分别调整框的宽高，让里面的媒体按 object-fit: cover 等比取景。 */
export function flightOf(from: FlightRect, to: FlightRect) {
  return {
    dx: to.x - from.x,
    dy: to.y - from.y,
    scale: from.w > 0 ? to.w / from.w : 1,
    scaleY: from.h > 0 ? to.h / from.h : 1,
  };
}

/**
 * 每种版式里，「画面」落在哪个块上。
 *
 * 用户 m14515 报的 bug 就是这里没有分模式：原来三种版式一律飞向
 * `.theater-screen`（那块黑底），但拼贴的画面其实只占它左上 63%×65%，
 * 于是非全屏时画面会飞偏、还飞大了。相集是整块铺满，透明版式压根没有画面——
 * 那时退回 `.theater-screen` 当落点是唯一说得通的。
 *
 * 顺序有意义：先匹配到的就是落点。
 */
export const FLIGHT_SELECTORS: Readonly<Record<string, readonly string[]>> = {
  collage: ['.tpl-block-media'],
  photo: ['.tpl-photo-media'],
  desktop: ['.theater-screen'],
};

/** 不知道版式时按相集处理：整个屏幕也是合理的落点。 */
export function flightSelectors(template: string): readonly string[] {
  return FLIGHT_SELECTORS[template] ?? ['.theater-screen'];
}

/** 两块矩形有交集时取交集，没有交集就退回外框——飞到一个不存在的缝里没有意义。 */
export function clipRect(rect: FlightRect, bounds: FlightRect): FlightRect {
  const x = Math.max(rect.x, bounds.x);
  const y = Math.max(rect.y, bounds.y);
  const right = Math.min(rect.x + rect.w, bounds.x + bounds.w);
  const bottom = Math.min(rect.y + rect.h, bounds.y + bounds.h);
  if (right <= x || bottom <= y) return bounds;
  return { x, y, w: right - x, h: bottom - y };
}

/** 从一串候选里挑第一个真正有面积的，并夹进屏幕边界。都没有就退回屏幕本身。 */
export function pickFlightRect(
  candidates: readonly (FlightRect | null | undefined)[],
  bounds: FlightRect,
): FlightRect {
  for (const rect of candidates) {
    if (!rect || rect.w <= 0 || rect.h <= 0) continue;
    return clipRect(rect, bounds);
  }
  return bounds;
}
