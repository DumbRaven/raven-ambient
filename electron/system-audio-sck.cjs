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

/** 多久没收到音频块就判为静音。SCK 静音时零块，留 1.5 秒是给播放器切歌的空档。 */
const SILENCE_MS = 1500;

/** 看门狗多久查一次「有没有超时」。250ms 比 SILENCE_MS 小一个量级，判得不会晚太多。 */
const SILENCE_TICK_MS = 250;

/** 电平推送的最小间隔。SCK 每秒给 ~50 块，原样转发等于每秒唤醒页面 50 次。 */
const EMIT_MS = 90;

/** 抓不到目标时的重试间隔（播放器刚启动、或歌还没开始放的时候会走到这里）。 */
const RETRY_MS = 3000;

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
  const aliases = BUNDLE_NAMES[want] || [];
  for (const alias of aliases) {
    const lower = alias.toLowerCase();
    const hit = apps.find(app => String(app?.applicationName || '').toLowerCase().includes(lower));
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

/** 权限类错误和「程序坏了」要说两句不同的话，下一步动作也完全不同。 */
function looksLikePermission(message) {
  return /permission|not granted|TCC|denied/i.test(String(message || ''));
}

/**
 * @param {{ isMainWindow: (sender: Electron.WebContents) => boolean }} options
 */
function attachSystemAudio({ isMainWindow }) {
  /** 同一时间只允许一路抓取。切换目标就整体重建——比维护「换 pid」的分支简单可靠。 */
  let job = null;

  function send(target, channel, payload) {
    if (!target || target.isDestroyed()) return;
    target.send(channel, payload);
  }

  function stop() {
    if (!job) return;
    const current = job;
    job = null;
    if (current.retry) clearTimeout(current.retry);
    if (current.silence) clearInterval(current.silence);
    try { current.capture.stopCapture(); } catch { /* 已经停了 */ }
    try { current.capture.dispose(); } catch { /* 已经释放了 */ }
  }

  /**
   * 起一路抓取。
   *
   * 返回 false 表示「这条路不存在」（原生模块缺失 / 平台不是 mac / 子窗口来请求），
   * 页面据此退回虚拟声卡那条老路；返回 true 只代表「已经挂上了」，
   * 有没有声音要靠随后推来的电平。
   */
  function watch(sender, bundle) {
    if (process.platform !== 'darwin') return false;
    if (typeof isMainWindow === 'function' && !isMainWindow(sender)) return false;

    const loaded = loadAddon();
    if (loaded.error) {
      send(sender, 'line:state', { ok: false, reason: 'missing' });
      return false;
    }

    stop();
    const { mod } = loaded;
    const capture = new mod.AudioCapture();
    const current = {
      capture,
      bundle: String(bundle || ''),
      lastAt: 0,
      emittedAt: 0,
      lastSent: -1,
      silence: null,
      retry: null,
      target: null,
    };
    job = current;

    const emitLevel = (level) => {
      current.emittedAt = Date.now();
      current.lastSent = level;
      send(sender, 'line:level', level);
    };

    capture.on('audio', sample => {
      if (job !== current) return;
      current.lastAt = Date.now();
      const raw = typeof sample?.rms === 'number' && Number.isFinite(sample.rms) ? Math.max(0, Math.min(1, sample.rms)) : 0;
      // 90ms 节流里丢掉的那些块不补发：电平是「此刻多响」，补发过期值只会让包络抖。
      if (Date.now() - current.emittedAt < EMIT_MS) return;
      emitLevel(raw);
    });

    capture.on('error', error => {
      if (job !== current) return;
      send(sender, 'line:state', { ok: false, reason: looksLikePermission(error?.message) ? 'denied' : 'error', detail: error?.message });
    });

    // 静音看门狗：见文件顶部事实 1——静音期间一个块都没有，只能靠「多久没收到」判。
    current.silence = setInterval(() => {
      if (job !== current) return;
      if (Date.now() - current.lastAt > SILENCE_MS && current.lastSent !== 0) emitLevel(0);
    }, SILENCE_TICK_MS);

    const arm = async () => {
      if (job !== current) return;
      try {
        const apps = await capture.getAudioApps();
        const hit = pickAudioApp(apps, current.bundle);
        if (!hit) {
          /**
           * 没找到目标：两种正常情况——页面还没拿到「现在是谁在放」，
           * 或者播放器刚退出。先如实说「挂上了、还没目标」，3 秒后再找一次。
           * 这里不能报错：页面在 line mode 里等一下就会有 now-playing。
           */
          /**
           * verifyPermissions 是**同步**的（直接返回 {granted, message}），
           * 别对它调 .catch —— 那会抛 "catch is not a function"，然后被外层
           * catch 当成抓取失败，而且错误文本里带 permission 字样，会被
           * looksLikePermission 误判成「用户拒绝了授权」，让用户白跑设置页。
           * 这里两种形状都接：万一以后改成 Promise 也不会坏。
           */
          const permission = (() => {
            try {
              const raw = typeof mod.AudioCapture?.verifyPermissions === 'function' ? mod.AudioCapture.verifyPermissions() : null;
              return raw && typeof raw.then === 'function' ? null : raw;
            } catch { return null; }
          })();
          if (permission && permission.granted === false) {
            send(sender, 'line:state', { ok: false, reason: 'denied', detail: permission.message });
            return;
          }
          send(sender, 'line:state', { ok: true, reason: 'idle' });
          current.retry = setTimeout(arm, RETRY_MS);
          return;
        }
        current.target = hit.processId;
        await capture.startCapture(hit.processId);
        send(sender, 'line:state', { ok: true, reason: 'live' });
      } catch (error) {
        const denied = looksLikePermission(error?.message);
        send(sender, 'line:state', { ok: false, reason: denied ? 'denied' : 'error', detail: error?.message });
        if (!denied) current.retry = setTimeout(arm, RETRY_MS);
      }
    };
    void arm();
    return true;
  }

  return { watch, stop };
}

module.exports = { attachSystemAudio, pickAudioApp };
