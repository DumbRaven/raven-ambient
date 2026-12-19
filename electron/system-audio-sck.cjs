/**
 * macOS 上抓「外部播放器」自己的音频：ScreenCaptureKit 按 App 抓。
 *
 * 为什么不用虚拟声卡（BlackHole）：那是 HAL 音频插件，必须装进
 * /Library/Audio/Plug-Ins/HAL 再重启 coreaudiod，要管理员密码，而且是 GPLv3，
 * 打进闭源安装包要一并提供源码。SCK 是系统自带（macOS 13+），只要用户点一次
 * 「屏幕与系统音频录制」授权，不碰系统输出——用户照常从扬声器听。
 *
 * 三个只有实测才知道的事实（详见 docs/macOS-实测记录.md 第十五节）：
 *   1. **没声音时一块数据都不给**。`audio` 事件在静音期间完全不触发，
 *      所以「静音」不能靠读数判断，只能靠「多久没收到块」——见 SILENCE_MS 看门狗。
 *   2. **电平不随系统输出音量变**。音量 80 与 15 测出来只差 0.2dB：
 *      抓的是 App 自己的音轨，不是扬声器输出。好处是用户把音量拧小，避让照样触发。
 *   3. **必须按 App 抓，不能抓整机**。抓整机（captureDisplay）会把这台机器上
 *      所有声音一起收进来，包括我们自己放的环境音——那就成了「自己压自己」的回环。
 *      按 App 抓天然隔离，而且播放器最小化/隐藏之后照样能抓。
 *
 * 这一层只负责「量出 RMS 并推给页面」，声音不进 WebAudio：
 * 外部音乐本来就由别的 App 放给扬声器，我们只是旁路测一下它有多响。
 */

const path = require('node:path');
const os = require('node:os');
const { powerMonitor, systemPreferences } = require('electron');
const { appVolume, watchOutputs } = require('./mac-audio.cjs');

/** 多久没收到音频块就判为静音。SCK 静音时零块，留 1.5 秒是给播放器切歌的空档。 */
const SILENCE_MS = 1500;

/** 看门狗多久查一次「有没有超时」。250ms 比 SILENCE_MS 小一个量级，判得不会晚太多。 */
const SILENCE_TICK_MS = 250;

/** 电平推送的最小间隔。SCK 每秒给 ~50 块，原样转发等于每秒唤醒页面 50 次。 */
const EMIT_MS = 90;

/** 抓不到目标时的重试间隔（播放器刚启动、或歌还没开始放的时候会走到这里）。 */
const RETRY_MS = 3000;

// SDK 1.3.6 的 didStopWithError 只写系统日志。输出持续活跃却没有样本时补救一次。
const STALLED_MS = 12000;

/**
 * bundle id → App 名的兜底对照。
 *
 * 按 bundle id 匹配是首选（`getAudioApps()` 的条目里就带 bundleIdentifier）。
 * 但同一个播放器的 bundle id 会变（网易云 3.x 从 com.netease.163music 起就没动过，
 * 但别的播放器不一定），而 App 名是用户能看见的那个，所以留一张小表兜底。
 * 表里没有的就只能按 bundle id 匹配，匹配不到就如实报「没找到」——
 * 不猜，猜错了会去抓一个不相干的 App。
 */
const BUNDLE_NAMES = {
  'com.apple.music': ['Music', '音乐'],
  'com.apple.itunes': ['Music', 'iTunes'],
  'com.netease.163music': ['网易云音乐', 'NeteaseMusic'],
  'com.tencent.qqmusicmac': ['QQ音乐', 'QQ 音乐'],
  'com.spotify.client': ['Spotify'],
  'com.google.chrome': ['Google Chrome', 'Chrome'],
  'com.microsoft.edgemac': ['Microsoft Edge', 'Edge'],
  'com.apple.safari': ['Safari'],
  'org.mozilla.firefox': ['Firefox'],
};

/**
 * 在 SCK 报上来的 App 列表里找出要抓的那一个。
 *
 * 纯函数，单独拿出来是为了能直接单测——这段匹配逻辑没有原生依赖，
 * 而它错了的表现是「静默抓了另一个 App」，最难查。
 *
 * @param {Array<{processId:number, bundleIdentifier?:string, applicationName?:string}>} apps
 * @param {string} bundle 现在播放器的 bundle id（页面从系统媒体会话拿到）
 * @returns {object|null}
 */
function pickAudioApp(apps, bundle) {
  if (!Array.isArray(apps) || apps.length === 0) return null;
  const want = String(bundle || '').trim().toLowerCase();
  if (!want) return null;
  const byBundle = apps.find(app => String(app?.bundleIdentifier || '').toLowerCase() === want);
  if (byBundle) return byBundle;
  const aliases = Object.hasOwn(BUNDLE_NAMES, want) ? BUNDLE_NAMES[want] : [];
  for (const alias of aliases) {
    const lower = alias.toLowerCase();
    // Music 是其他播放器名称常见的一部分，兜底也要完整匹配，避免误抓 QQMusic。
    const hit = apps.find(app => String(app?.applicationName || '').trim().toLowerCase() === lower);
    if (hit) return hit;
  }
  return null;
}

/**
 * 懒加载原生模块。
 *
 * 顶层不能 require：Windows 上这个包根本不安装（package.json 里 `"os": ["darwin"]`，
 * 我们放在 optionalDependencies），顶层 require 会让主进程在 Windows 上直接崩，
 * 而那台机器连这个功能都不需要。
 *
 * 打包之后的路径要单独试：这个模块**不在 asar 里**。electron-builder 只会把
 * production dependencies 里实际用到的收进 asar，而这个包是整棵拷到
 * `Resources/sck/node_modules/`（见 package.json 的 build.mac.extraResources）——
 * 原生 .node 放 asar 里也加载不了。所以先按绝对路径试，再退回普通解析（开发态）。
 */
function loadAddon() {
  const tries = [];
  if (process.resourcesPath) tries.push(path.join(process.resourcesPath, 'sck', 'node_modules', 'screencapturekit-audio-capture'));
  tries.push('screencapturekit-audio-capture');
  let last = null;
  for (const id of tries) {
    try {
      return { mod: require(id) };
    } catch (error) {
      last = error;
    }
  }
  return { error: last };
}

/** 只把明确属于播放器或浏览器的音频输出算进去，排除 Raven 和系统提示音。 */
function knownOutputs(bundles) {
  const outputs = new Map();
  for (const bundle of bundles) {
    const key = bundle.toLowerCase().replace(/\.helper(?:\..*)?$/, '');
    if (Object.hasOwn(BUNDLE_NAMES, key)) outputs.set(key, bundle.slice(0, key.length));
  }
  return [...outputs.values()];
}

// SDK 的 verifyPermissions() 会把「桌面没有 App」也判为拒绝授权。优先询问系统本身。
function accessDenied(error) {
  let status;
  try { status = systemPreferences?.getMediaAccessStatus('screen'); } catch { /* 老系统可缺此项 */ }
  if (status === 'granted') return false;
  return status === 'denied' || status === 'restricted' || status === 'not-determined'
    || /permission denied|permission is not granted|not authorized|TCC denied/i.test(String(error?.message));
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function attachSystemAudio({ isMainWindow }) {
  let job = null;

  function send(sender, channel, payload) {
    if (!sender || sender.isDestroyed()) return;
    sender.send(channel, payload);
  }

  function release(current) {
    const capture = current.capture;
    // 先断开归属，再停流，避免旧回调清掉新一轮的电平。
    current.capture = null;
    current.target = null;
    current.emittedAt = 0;
    current.volumeRequest?.abort();
    current.volumeRequest = null;
    if (current.level !== 0) send(current.sender, 'line:level', 0);
    current.level = 0;
    try { capture?.stopCapture(); } catch { /* 目标进程可能已退出 */ }
    try { capture?.dispose(); } catch { /* 允许重复释放 */ }
  }

  function stop() {
    const current = job;
    if (!current) return;
    job = null;
    clearInterval(current.timer);
    powerMonitor.off('resume', current.resume);
    current.stopOutputs?.();
    release(current);
  }

  function report(current, reason) {
    const app = current.target?.bundleIdentifier || '';
    const others = current.outputs.filter(id => id.toLowerCase() !== app.toLowerCase());
    const ok = reason === 'live' || reason === 'idle';
    send(current.sender, 'line:state', { ok, reason, app, others });
  }

  function fail(current, error) {
    const denied = accessDenied(error);
    release(current);
    report(current, denied ? 'denied' : 'error');
    if (denied) stop();
  }

  function refresh(current) {
    release(current);
    report(current, 'idle');
    current.recheckAt = 0;
    if (current.desired) void connect(current);
  }

  async function connect(current) {
    if (job !== current || current.connecting) return;
    current.connecting = true;
    current.recheckAt = Date.now() + RETRY_MS;
    let capture = current.capture;
    try {
      if (!capture) {
        capture = new current.AudioCapture();
        current.capture = capture;
        capture.on('error', error => {
          if (current.capture === capture) fail(current, error);
        });
        capture.on('audio', sample => {
          if (current.capture !== capture) return;
          current.lastAt = Date.now();
          current.recovered = false;
          if (current.lastAt - current.emittedAt < EMIT_MS) return;
          current.emittedAt = current.lastAt;
          current.level = Number.isFinite(sample?.rms) ? Math.max(0, Math.min(1, sample.rms)) : 0;
          send(current.sender, 'line:level', current.level);
        });
      }
      const apps = await capture.getAudioApps();
      if (job !== current || current.capture !== capture) return;
      const hit = pickAudioApp(apps, current.desired);
      if (!hit || !Number.isInteger(hit.processId) || hit.processId <= 0 || hit.processId === process.pid) {
        if (accessDenied()) {
          report(current, 'denied');
          stop();
        } else {
          report(current, 'idle');
        }
        return;
      }
      // 直接传枚举所得的 ApplicationInfo，传 PID 会让 SDK 同步多枚举一次。
      const started = await capture.startCapture(hit);
      if (job !== current || current.capture !== capture) {
        // 兼容异步实现：取消时 startCapture 还没完成，旧 stop 可能早于真正起流。
        if (started) capture.stopCapture();
        return;
      }
      if (!started) throw new Error('ScreenCaptureKit 未启动');
      current.target = hit;
      current.lastAt = Date.now();
      report(current, 'live');
    } catch (error) {
      if (job === current && current.capture === capture) fail(current, error);
    } finally {
      current.connecting = false;
    }
  }

  function watch(sender, bundle) {
    if (process.platform !== 'darwin' || (isMainWindow && !isMainWindow(sender))) return false;
    stop();
    if (Number(os.release().split('.')[0]) < 22) {
      send(sender, 'line:state', { ok: false, reason: 'unsupported' });
      return false;
    }
    const loaded = loadAddon();
    if (loaded.error) {
      send(sender, 'line:state', { ok: false, reason: 'missing' });
      return false;
    }
    const requested = String(bundle || '').trim();
    const current = {
      sender, desired: requested, AudioCapture: loaded.mod.AudioCapture,
      capture: null, target: null, outputs: [], connecting: false,
      level: 0, emittedAt: 0, lastAt: 0, recheckAt: 0,
      timer: null, stopOutputs: null, volumeRequest: null,
      activeSince: 0, recovered: false,
      resume() {
        if (job !== current) return;
        // 睡眠前的电平和原生流均可能过期，即使播放器仍是同一个进程。
        current.recovered = false;
        refresh(current);
      },
    };
    job = current;
    powerMonitor.on('resume', current.resume);
    current.stopOutputs = watchOutputs(bundles => {
      if (job !== current) return;
      current.outputs = knownOutputs(bundles);
      // 没有媒体会话时，只有唯一一个活跃的已知播放器才可作为目标。
      const desired = requested || (current.outputs.length === 1 ? current.outputs[0] : '');
      const active = current.outputs.some(id => id.toLowerCase() === desired.toLowerCase());
      if (!active || desired !== current.desired) current.activeSince = 0;
      if (active && !current.activeSince) current.activeSince = Date.now();
      if (desired !== current.desired) {
        current.desired = desired;
        current.recovered = false;
        refresh(current);
      } else if (current.target) {
        report(current, 'live');
      } else if (!desired && !current.connecting) {
        // 多个应用同时打开输出时没有唯一目标，仍要更新设置中的活跃应用列表。
        report(current, 'idle');
      }
    });
    current.timer = setInterval(() => {
      if (job !== current) return;
      if (sender.isDestroyed() || (isMainWindow && !isMainWindow(sender))) {
        stop();
        return;
      }
      const now = Date.now();
      if (current.level !== 0 && now - current.lastAt > SILENCE_MS) {
        current.level = 0;
        send(sender, 'line:level', 0);
      }
      // 静音和真实断流都没有数据。Core Audio 只证明应用持有输出，仍可能是暂停。
      // 直到再次收到样本前，每个目标只允许一次主动恢复，避免每隔 12 秒重启。
      if (current.target && current.activeSince && !current.recovered &&
          now - Math.max(current.activeSince, current.lastAt) >= STALLED_MS) {
        current.recovered = true;
        refresh(current);
        return;
      }
      if (now < current.recheckAt) return;
      current.recheckAt = now + RETRY_MS;
      // 同一播放器重开仍报相同 bundle；旧 PID 已退出时必须重新枚举。
      if (current.target && !alive(current.target.processId)) {
        current.recovered = false;
        refresh(current);
        return;
      }
      if (!current.target && (current.desired || !current.capture)) void connect(current);
    }, SILENCE_TICK_MS);
    current.timer.unref?.();
    void connect(current);
    return true;
  }

  async function volume(app, value) {
    const current = job;
    if (!app || !current?.target || typeof app !== 'string') return null;
    if (current.target.bundleIdentifier?.toLowerCase() !== app.toLowerCase()) return null;
    if (!alive(current.target.processId)) return null;
    current.volumeRequest?.abort();
    const request = new AbortController();
    current.volumeRequest = request;
    const result = await appVolume(app, value, request.signal);
    if (job !== current || current.volumeRequest !== request) return null;
    current.volumeRequest = null;
    return result;
  }

  return { watch, stop, volume };
}

module.exports = { attachSystemAudio, pickAudioApp };
