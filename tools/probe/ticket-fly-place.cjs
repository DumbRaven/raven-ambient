/**
 * 用离屏 Electron 输入拖动真实票根。动画事件在 React 卸载票面之前量实际落点，
 * 避免从中间帧反推坐标或把宽高当成同一个缩放。先运行 npm run build。
 * 用 Electron 启动 tools/probe/ticket-fly-place.cjs，清掉 ELECTRON_RUN_AS_NODE。
 */
const assert = require('node:assert/strict');
const { launch, report, guard, wait, MEDIA_DIR } = require('./harness.cjs');
const { seedImages } = require('./seed-images.cjs');

const layouts = [
  ['collage', '拼贴', '.tpl-block-media'],
  ['photo', '相集', '.tpl-photo-media'],
  ['desktop', '透明', '.theater-screen'],
];
const sizes = [[680, 980], [1280, 900], [780, 560], [360, 620]];

// 事件在捕获阶段测量，React 收到 ticket-fly 结束事件会立刻拆掉整个浮层。
function observe(selector) {
  const stage = document.querySelector('.ticket-stage');
  const room = stage.closest('.media-room');
  const panel = stage.querySelector('.ticket-lift-panel');
  const lift = stage.querySelector('.ticket-lift');
  const result = window.tearReport = { down: 0, moves: 0, up: 0, cancelled: 0, finished: [] };
  const keys = ['left', 'top', 'right', 'bottom'];
  const target = () => {
    const screen = room.querySelector('.theater-screen').getBoundingClientRect();
    const area = room.querySelector(selector).getBoundingClientRect();
    return {
      left: Math.max(screen.left, area.left), top: Math.max(screen.top, area.top),
      right: Math.min(screen.right, area.right), bottom: Math.min(screen.bottom, area.bottom),
    };
  };
  panel.addEventListener('pointerdown', e => { if (e.isTrusted) result.down++; });
  panel.addEventListener('pointermove', e => { if (e.isTrusted && e.buttons) result.moves++; });
  panel.addEventListener('pointerup', e => { if (e.isTrusted) result.up++; });
  panel.addEventListener('pointercancel', e => { if (e.isTrusted) result.cancelled++; });
  stage.addEventListener('animationend', e => {
    if (!['ticket-slide', 'ticket-fly'].includes(e.animationName)) return;
    result.finished.push({ name: e.animationName, ms: Math.round(e.elapsedTime * 1000) });
    if (e.animationName === 'ticket-slide') {
      result.cleared = panel.getBoundingClientRect().top >= innerHeight;
      result.fromHeight = lift.getBoundingClientRect().height;
      result.fromY = lift.getBoundingClientRect().top;
      return;
    }
    const rect = e.target.getBoundingClientRect();
    const goal = target();
    result.goal = goal;
    result.endHeight = lift.getBoundingClientRect().height;
    result.endY = lift.getBoundingClientRect().top;
    result.diff = keys.map(k => +(rect[k] - goal[k]).toFixed(3));
  }, true);
}

guard(async () => {
  const media = seedImages(6);
  const { win, run } = await launch({
    width: 1280, height: 900, template: 'collage', expand: false,
    patch: { media, mediaDirs: [MEDIA_DIR] },
  });
  const api = win.webContents.debugger;
  api.attach('1.3');
  const check = async condition => {
    const end = Date.now() + 4500;
    while (Date.now() < end) {
      if (await run(condition)) return;
      await wait(25);
    }
    const state = await run('({phase:document.querySelector(".ticket-stage")?.dataset.phase, result:window.tearReport})');
    throw new Error(condition + ' ' + JSON.stringify(state));
  };
  const frame = () => run('new Promise(done => requestAnimationFrame(() => done(true)))');
  const mouse = (type, x, y) => api.sendCommand('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
  async function drag(fraction, cancel = false) {
    const box = await run('document.querySelector(".ticket-lift-panel").getBoundingClientRect().toJSON()');
    const x = Math.round(box.x + box.width / 2);
    const start = Math.round(box.y + box.height * 0.32);
    const distance = Math.round(box.height * fraction);
    const touch = (type, y) => api.sendCommand('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchCancel' ? [] : [{ x, y }],
    });
    if (cancel) await touch('touchStart', start);
    else await mouse('mousePressed', x, start);
    for (let i = 1; i <= 6; i++) {
      const y = start + Math.round(distance * i / 6);
      if (cancel) await touch('touchMove', y);
      else await mouse('mouseMoved', x, y);
      await frame();
    }
    const actual = await run('document.querySelector(".ticket-lift-panel").getBoundingClientRect().top');
    assert.ok(Math.abs(actual - box.top - distance) < 2, '拖动时票根未跟手 ' + JSON.stringify({ actual, distance, top: box.top }));
    if (cancel) await touch('touchCancel');
    else await mouse('mouseReleased', x, start + distance);
    if (cancel || fraction < 0.42) {
      await check('document.querySelector(".ticket-stage")?.dataset.phase === "idle" && document.querySelector(".ticket-lift")?.dataset.holding === "false"');
      await run('Promise.all(document.querySelector(".ticket-lift-panel").getAnimations().map(a => a.finished)).then(() => true)');
      const top = await run('document.querySelector(".ticket-lift-panel").getBoundingClientRect().top');
      assert.ok(Math.abs(top - box.top) < 1, '取消后没有归位');
    }
  }
  const rows = [];
  for (const [width, height] of sizes) {
    win.setContentSize(width, height);
    await check('innerWidth === ' + width + ' && innerHeight === ' + height);
    for (const reduced of [false, true]) {
      const value = reduced ? 'reduce' : 'no-preference';
      await api.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
      await check('matchMedia("(prefers-reduced-motion: ' + value + ')").matches');
      for (const [layout, label, selector] of layouts) {
        const context = { width, height, layout, reduced };
        console.log('START ' + JSON.stringify(context));
        await run('[...document.querySelectorAll(".theater-templates > button")].find(b => b.textContent.trim() === ' + JSON.stringify(label) + ').click()');
        await check('document.querySelector(".media-theater").dataset.template === ' + JSON.stringify(layout));
        const pick = await run('(' + (async () => {
          const list = [...document.querySelectorAll('.ticket-grid .ticket')];
          const card = list.findLast(b => b.getAttribute('aria-pressed') === 'false');
          card.scrollIntoView({ block: 'center', behavior: 'instant' });
          await new Promise(requestAnimationFrame);
          const r = card.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, index: list.indexOf(card) };
        }).toString() + ')()');
        await mouse('mousePressed', pick.x, pick.y);
        await mouse('mouseReleased', pick.x, pick.y);
        await check('!!document.querySelector(".ticket-lift-panel")');
        await run('Promise.all(document.querySelector(".ticket-lift").getAnimations().map(a => a.finished)).then(() => true)');
        await run('(' + observe.toString() + ')(' + JSON.stringify(selector) + ')');
        const current = 'document.querySelectorAll(".ticket-grid .ticket")[' + pick.index + '].getAttribute("aria-pressed")';
        await drag(0.2);
        await drag(0.52, true);
        assert.equal(await run(current), 'false', '取消后不能提前换片');
        await drag(0.52);
        await check('!document.querySelector(".ticket-stage") && ' + current + ' === "true"');
        const result = await run('window.tearReport');
        console.log('RESULT ' + JSON.stringify(result));
        assert.equal(result.down, 3);
        assert.equal(result.up, 2);
        assert.equal(result.cancelled, 1);
        assert.ok(result.moves >= 3);
        if (reduced) assert.deepEqual(result.finished, [], '减弱动态效果应跳过动画');
        else {
          assert.deepEqual(result.finished.map(e => e.name), ['ticket-slide', 'ticket-fly']);
          assert.equal(result.diff?.length, 4, '飞行结束时应有四边实测值');
          assert.ok(result.cleared, '票根应滑出视口');
          const { left, right, top, bottom } = result.goal;
          assert.ok(left >= -1 && right <= width + 1 && top >= -1 && bottom <= height + 1, '目标应在视口内');
        }
        rows.push({ ...context, diff: result.diff });
      }
    }
  }
  const errors = rows.filter(row => row.diff?.some(n => !Number.isFinite(n) || Math.abs(n) > 1));
  assert.equal(errors.length, 0, '落点四边误差超过 1px ' + JSON.stringify(errors));
  report({ passed: rows.length, rows });
});
