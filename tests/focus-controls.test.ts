// Node 不直接执行 TSX。内存编译实际组件，替换浏览器与 React 挂载环境，
// 保留 focus.ts 状态机、按钮处理器、键盘和小窗订阅，检查一次操作只发一个播放请求。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as focus from '../src/focus.ts';

const source = readFileSync(new URL('../src/FocusRoom.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  fileName: 'FocusRoom.tsx',
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
});

type Key = { key: string; code: string; target: object; preventDefault: () => void };
function space(send: (event: Key) => void, patch = {}) {
  let handled = false;
  send({ key: ' ', code: 'Space', target: {}, preventDefault: () => { handled = true; }, ...patch });
  return handled;
}

function mount() {
  const props = { active: true, hasSelection: true, playing: false, dialog: false };
  let plays = 0;
  let snapshot: { running: boolean; phase: focus.FocusPhase };
  let keydown: (key: Key) => void;
  let mini: (action: string) => void;
  let primary: () => void;
  let now = 10000;
  const slots: unknown[] = [];
  let index = 0;
  const hooks = {
    useCallback: (callback: Function) => callback,
    useEffectEvent: (callback: Function) => callback,
    useRef(value: unknown) { return slots[index++] ??= { current: value }; },
    useState(initial: unknown) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (next: unknown) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useEffect(effect: () => void, deps: unknown[]) {
      const previous = slots[index] as typeof deps | undefined;
      slots[index++] = deps;
      if (!previous || deps.some((value, i) => previous[i] !== value)) effect();
    },
  };
  function element(tag: string, attrs: { className?: string; onClick: () => void }) {
    if (tag === 'button' && attrs.className === 'primary-button') primary = attrs.onClick;
  }
  const modules: Record<string, unknown> = {
    react: hooks,
    'react/jsx-runtime': { jsx: element, jsxs: element },
    './focus': focus,
    './use-mini-disc': { useMiniDisc: () => null },
    './store.ts': { getText: () => null },
    './focus-bridge': {
      publishFocus: (value: typeof snapshot) => { snapshot = value; },
      listenFocusCommand: (listener: typeof mini) => { mini = listener; },
    },
  };
  const exports = {} as { default: (props: object) => void };
  runInNewContext(outputText, {
    require: (name: string) => modules[name] ?? {}, exports,
    Date: { now: () => now },
    document: { querySelector: () => props.dialog },
    window: {
      addEventListener: (_name: string, cb: typeof keydown) => { keydown = cb; },
      setInterval: () => 1,
    },
  });
  function render() {
    index = 0;
    exports.default({ ...props, onPlaySelection: () => { plays++; } });
    now += 1000;
  }
  render();
  return {
    props, render,
    get plays() { return plays; },
    get state() { return snapshot; },
    button() { primary(); render(); },
    key(patch = {}) { const handled = space(keydown, patch); render(); return handled; },
    mini(action = 'toggle') { mini(action); render(); },
  };
}

for (const entry of ['button', 'key', 'mini'] as const) {
  test('专注 ' + entry + ' 首次开始播放所选，暂停和继续保留手动停声', () => {
    const room = mount();
    room[entry]();
    assert.equal(room.state.running, true);
    assert.equal(room.plays, 1);
    room.props.playing = true;
    room.render();
    room[entry]();
    assert.equal(room.state.running, false);
    room.props.playing = false;
    room.render();
    room[entry]();
    assert.equal(room.state.running, true);
    assert.equal(room.plays, 1);
  });
}

test('小憩、长休息不自动开声，回到下一轮专注才播放', () => {
  const room = mount();
  for (let round = 1; round <= 4; round++) {
    room.mini('skip');
    assert.equal(room.state.phase, round === 4 ? 'longBreak' : 'break');
    room.button();
    room.key();
    room.mini();
    assert.equal(room.plays, round - 1);
    room.mini('skip');
    room.key();
    assert.equal(room.plays, round);
  }
});

test('已有播放或空选择只开计时，途中选片不会补播', () => {
  for (const playing of [false, true]) {
    const room = mount();
    room.props.hasSelection = playing;
    room.props.playing = playing;
    room.render();
    room.key();
    room.props.hasSelection = true;
    room.props.playing = false;
    room.render();
    assert.equal(room.state.running, true);
    assert.equal(room.plays, 0);
  }
});

test('专注空格尊重输入框、按钮、弹窗、组合键和已处理事件，长按只切换一次', () => {
  const room = mount();
  for (const patch of [
    { ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true },
    { isComposing: true }, { defaultPrevented: true }, { target: { isContentEditable: true } },
    ...['input', 'button', 'textarea', 'select'].map(tag => ({ target: { closest: (selector: string) => selector.includes(tag) } })),
  ]) assert.equal(room.key(patch), false);
  room.props.dialog = true;
  assert.equal(room.key(), false);
  assert.equal(room.state.running, false);
  room.props.dialog = false;
  assert.equal(room.key(), true);
  assert.equal(room.key({ repeat: true }), true);
  assert.equal(room.state.running, true);
  assert.equal(room.plays, 1);
});

test('专注小窗长按空格只切一次，按钮保留原生动作，长按回车不重复激活', () => {
  const html = readFileSync(new URL('../electron/mini.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const actions: string[] = [];
  let keydown!: (event: Key) => void;
  const buttons = new Map<string, () => void>();
  runInNewContext(script, {
    window: { raven: { send: (_: string, action: string) => actions.push(action), on() {} } },
    document: {
      getElementById: (id: string) => ({ addEventListener: (_: string, listener: () => void) => buttons.set(id, listener) }),
      addEventListener: (_: string, listener: typeof keydown) => { keydown = listener; },
    },
  });
  assert.equal(space(keydown), true);
  assert.equal(space(keydown, { repeat: true }), true);
  assert.equal(space(keydown, { ctrlKey: true }), false);
  assert.equal(space(keydown, { defaultPrevented: true }), false);
  assert.equal(space(keydown, { target: { closest: () => true } }), false);
  buttons.get('next')!();
  assert.equal(space(keydown, { key: 'Enter', code: 'Enter', repeat: true }), true);
  space(keydown, { key: 'Escape', code: 'Escape' });
  assert.deepEqual(actions, ['toggle', 'next', 'close']);
});
