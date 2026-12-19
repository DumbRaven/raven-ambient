/**
 * 先 npm run build，再用 Electron 运行 tools/probe/external-mode.cjs。
 * 独立临时用户目录，禁网、禁麦克风。用真实 preload、React 和音频导入流程，
 * 只在主进程边界模拟播放器、系统电平和音量，绝不启动或调节外部应用。
 */
require('./log-pipe.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain, session } = require('electron');

const root = path.resolve(__dirname, '../..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'raven-external-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('disable-background-networking');

const mac = process.platform === 'darwin';
const player = mac ? 'com.spotify.client' : 'Spotify.exe';
const watches = [];
let stops = 0;
const writes = [];
let volume = 43;
let waiting = true;

function mockPlayer() {
  ipcMain.on('update:check', event => {
    event.reply('update:result', { current: app.getVersion(), result: { status: 'current' } });
  });
  ipcMain.on('media:request', event => event.reply('media:message', { type: 'ready', dirs: [] }));
  ipcMain.on('now:action', (event, action) => {
    if (action === 'start' || action === 'ping') {
      event.reply('now:snapshot', { app: player, title: 'Ocean', status: 'Playing' });
    }
  });
  ipcMain.on('line:watch', (event, target) => {
    watches.push(target);
    // 特意让第一次打开悬着，等用户关掉并重开后才送回旧结果。
    if (waiting) return;
    const { id, app } = target;
    event.reply('line:state', { id, ok: true, reason: app ? 'live' : 'idle', app });
    event.reply('line:level', { id, level: app ? 0.12 : 0 });
  });
  ipcMain.on('line:stop', () => { stops++; });
  ipcMain.on('line:volume', (event, data) => {
    if (typeof data.value === 'number') {
      writes.push({ app: data.app, value: data.value });
      volume = data.value;
    }
    event.reply('line:volume-result', { id: data.id, value: data.app === player ? volume : null });
  });
}

// 一秒静音，真实 WAV 容器。这样连 ffmpeg 和已有音频文件都不需要。
function sample() {
  const wav = Buffer.alloc(44 + 16000);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  const file = path.join(profile, '雨声.wav');
  fs.writeFileSync(file, wav);
  return file;
}

async function until(label, test, timeout = 6000) {
  const end = Date.now() + timeout;
  do {
    if (await test()) return;
    await wait(40);
  } while (Date.now() < end);
  throw new Error('等待超时：' + label);
}

async function run() {
  const offline = session.defaultSession;
  offline.setPermissionRequestHandler((_win, _permission, reply) => reply(false));
  offline.setPermissionCheckHandler(() => false);
  offline.webRequest.onBeforeRequest((request, reply) => {
    reply({ cancel: !/^(file|data|blob|devtools):/.test(request.url) });
  });
  mockPlayer();
  const win = new BrowserWindow({
    width: 760, height: 980, show: false,
    webPreferences: {
      offscreen: true, backgroundThrottling: false, sandbox: true,
      nodeIntegration: false, contextIsolation: true, preload: path.join(root, 'electron/preload.cjs'),
    },
  });
  const web = win.webContents;
  await win.loadFile(path.join(root, 'dist/index.html'));
  const evaluate = source => web.executeJavaScript(source, true);
  const check = (test, timeout) => until(test, () => evaluate(test), timeout);
  await check('!!window.raven && !document.querySelector("#splash") && !!document.querySelector(".empty-cabinet button:enabled")', 12000);

  const debuggerApi = web.debugger;
  debuggerApi.attach('1.3');
  const input = (method, params) => debuggerApi.sendCommand('Input.' + method, params);
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  async function click(selector) {
    await check('!!' + select(selector));
    const position = await evaluate('(' + (async el => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      await new Promise(requestAnimationFrame);
      const rect = el.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      if (!el.contains(document.elementFromPoint(x, y))) return null;
      return { x, y };
    }).toString() + ')(' + select(selector) + ')');
    assert.ok(position, '控件未显示或被遮挡：' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await input('dispatchMouseEvent', { type, ...position, button: 'left', clickCount: 1 });
    }
  }
  async function key(key, windowsVirtualKeyCode) {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await input('dispatchKeyEvent', { key, type, windowsVirtualKeyCode });
    }
  }
  const idleDialog = 'dialog[open][data-motion="idle"]';
  const toggle = '.line-mode-toggle';
  const range = '.line-volume input[type="range"]';
  const cabinet = 'JSON.parse(localStorage.getItem("raven-cabinet-v2"))';
  const closeDialog = async () => {
    await click('.modal-close');
    await check('!document.querySelector("dialog[open]")');
  };
  // 刻意在本地模式选过「音乐」后取消，防止旧类型污染下一次导入。
  await click('.empty-cabinet button');
  await check('!!' + select(idleDialog));
  const selected = 'document.querySelector(".import-types .selected")?.textContent';
  assert.match(await evaluate(selected), /环境音/);
  await click('.import-types button:first-child');
  assert.match(await evaluate(selected), /音乐唱片/);
  await closeDialog();

  await click('button[aria-label="空间设置"]');
  await check('!!' + select(idleDialog));
  await click(toggle);
  await until('首次跟随播放器', () => watches.at(-1)?.app === player);
  const old = watches.at(-1);
  const beforeCancel = stops;
  await click(toggle);
  await check(cabinet + '.lineMode === false');
  await until('取消尚未完成的接入', () => stops > beforeCancel);
  waiting = false;
  const beforeReopen = watches.length;
  await click(toggle);
  await until('重开后重新跟随播放器', () => watches.length > beforeReopen && watches.at(-1).app === player);
  assert.notEqual(watches.at(-1).id, old.id);
  await check(cabinet + '.lineMode && document.querySelector(".line-in-meter")?.textContent.includes("Spotify")');
  if (mac) await click('.line-volume-connect');
  await check(select(range) + '?.value === "43"');
  web.send('line:state', { id: old.id, ok: false, reason: 'denied' });
  web.send('line:level', { id: old.id, level: 0 });
  await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  assert.equal(await evaluate('!!document.querySelector(".line-in-error")'), false, '前一次打开的错误应被忽略');
  assert.equal(writes.length, 0, '接入时只读音量');
  await evaluate(select(range) + '.focus()');
  await key('ArrowRight', 39);
  await until('用户调整音量', () => writes.length > 0);
  assert.deepEqual(writes, [{ app: player, value: 44 }]);
  await check(select(range) + '.value === "44"');
  if (!mac) {
    const { id } = watches.at(-1);
    await key('Home', 36);
    await until('静音', () => volume === 0);
    web.send('line:state', { id, ok: true, app: player, reason: 'idle' });
    await check(select(range) + '?.value === "0"');
    await key('ArrowRight', 39);
    await until('静音后恢复', () => volume === 1);
    // 模拟用户通过系统音量合成器调回原来的测试值，再恢复播放。
    volume = 44;
    web.send('line:state', { id, ok: true, app: player, reason: 'live' });
    await check(select(range) + '?.value === "44"');
    assert.deepEqual(writes.map(op => op.value), [44, 0, 1]);
  }
  const manualWrites = writes.length;
  // 直接触发 select 的 change，避免 macOS 按方向键时弹出原生菜单。
  await evaluate('(' + (el => {
    el.value = '15';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }).toString() + ')(document.querySelector(".sleep-select select"))');
  await check('!!document.querySelector(".dock-disc-sleep")');
  await closeDialog();
  console.log('PASS 取消后重开，忽略旧回复，仅调整跟随播放器的音量 43 → 44');

  await click('.empty-cabinet button');
  await check('!!' + select(idleDialog));
  const checkDefault = async () => {
    assert.equal(await evaluate('document.querySelector("#modal-title").textContent'), '收藏环境音');
    assert.equal(await evaluate('!!document.querySelector(".import-types")'), false);
  };
  await checkDefault();
  const { root: documentNode } = await debuggerApi.sendCommand('DOM.getDocument');
  const { nodeId } = await debuggerApi.sendCommand('DOM.querySelector', {
    nodeId: documentNode.nodeId, selector: 'input[aria-label="选择本地音频文件"]',
  });
  await debuggerApi.sendCommand('DOM.setFileInputFiles', { nodeId, files: [sample()] });
  await check('!document.querySelector("dialog[open]") && document.querySelector(".record-name")?.textContent === "雨声"', 15000);
  assert.equal(await evaluate(cabinet + '.records[0].category'), 'ambient');
  const selectedTab = '[aria-label="唱片分类"] button:first-of-type';
  const links = '.cabinet-layout[data-motion=idle] .selection-links button';
  const currentTab = select('[aria-label="唱片分类"] button[aria-pressed=true]') + '?.textContent';
  async function checkSelectionLinks(expected) {
    await check('!!' + select(links));
    assert.equal(await evaluate(currentTab), '已选择');
    const labels = await evaluate('Array.from(document.querySelectorAll(' + JSON.stringify(links) + '), el => el.textContent.trim())');
    assert.deepEqual(labels, expected);
  }
  await click(selectedTab);
  await checkSelectionLinks(['挑选环境音']);
  await click('.add-to-shelf');
  await check('!!' + select(idleDialog));
  await checkDefault();
  await closeDialog();
  console.log('PASS 首次和再次收藏默认环境音，导入后可见');

  // 只切换模式，保持同一个有收藏、无选择的唱片柜，核对按钮名称和实际跳转。
  async function switchMode(external) {
    await click('button[aria-label="空间设置"]');
    await check('!!' + select(idleDialog));
    await click(toggle);
    await check(cabinet + '.lineMode === ' + external);
    await closeDialog();
  }
  await switchMode(false);
  await checkSelectionLinks(['挑选音乐', '挑选环境音']);
  await click(links + ':first-of-type');
  await check(currentTab + ' === "音乐" && !!document.querySelector(".cabinet-layout[data-motion=idle] .no-results")');
  await click(selectedTab);
  await checkSelectionLinks(['挑选音乐', '挑选环境音']);
  await click(links + ':last-of-type');
  await check(currentTab + ' === "环境音" && !!document.querySelector(".cabinet-layout[data-motion=idle] .record-card")');
  await click(selectedTab);
  await checkSelectionLinks(['挑选音乐', '挑选环境音']);
  await switchMode(true);
  await checkSelectionLinks(['挑选环境音']);
  await click(links + ':only-of-type');
  await check(currentTab + ' === "环境音"');
  await check('!!document.querySelector(".cabinet-layout[data-motion=idle] .record-grid .record-card")');
  console.log('PASS 已选择空态：本地可去音乐或环境音，外部只可去环境音');
  await click('.select-record');
  await check('!!document.querySelector(".record-card.selected .playing-bars")');
  console.log('PASS 空柜先开外部模式，加入第一张环境音自动起声');
  await click('.edit-notes');
  await check('!!' + select(idleDialog));
  await click('dialog textarea');
  const draft = '定时结束也能保留的雨声介绍';
  await input('insertText', { text: draft });
  await check('document.querySelector("dialog textarea").value === ' + JSON.stringify(draft));
  // 只快进探针的页面时钟。等倒计时图标消失，证明定时确实触发了。
  await evaluate('Date.now = ((original) => () => original() + 16 * 60000)(Date.now); true');
  await check('!document.querySelector(".dock-disc-sleep")');
  assert.equal(await evaluate(select(idleDialog + ' textarea') + '?.value'), draft);
  await click('dialog form button[type="submit"]');
  await check('!document.querySelector("dialog[open]")');
  assert.equal(await evaluate(cabinet + '.records[0].description'), draft);
  console.log('PASS 定时结束后草稿仍可编辑和保存');

  const beforeReload = watches.length;
  await win.loadFile(path.join(root, 'dist/index.html'));
  await until('恢复上次外部模式时自动跟随正在播放的程序', () =>
    watches.length > beforeReload && watches.at(-1).app === player);
  await check('!document.querySelector("#splash") && !!document.querySelector(".dock-disc.playing")', 12000);
  await click('button[aria-label="空间设置"]');
  await check('!!' + select(idleDialog));
  if (mac) await click('.line-volume-connect');
  await check(select(range) + '?.value === "44"');
  assert.equal(writes.length, manualWrites, '重新打开应用时应读取播放器实际音量，不能自动写入旧值');
  console.log('PASS 已开启外部音乐时重新载入，直接恢复播放器，音量只读');

  const live = watches.at(-1);
  const level = 'document.querySelector(".line-in-meter span")?.style.getPropertyValue("--level")';
  web.send('line:level', { id: live.id, level: 0.12 });
  await check(level + ' === "60%"');
  web.send('now:snapshot', { app: '', title: '', status: 'None' });
  await until('播放器退出，停止跟随旧目标', () => watches.at(-1).app === '');
  web.send('line:level', { id: live.id, level: 0.18 });
  await check(level + ' === "0%" && !document.querySelector(".line-volume")');
  await wait(360); // 跨过一次 200ms 节流，排除旧电平迟到后又被写回。
  assert.equal(await evaluate(level), '0%');
  console.log('PASS 播放器退出后电平归零、隐藏滑杆，迟到的旧电平不会恢复');
  win.destroy();
}

app.whenReady().then(run).then(() => app.exit(0)).catch(error => {
  console.error(error);
  app.exit(1);
});
