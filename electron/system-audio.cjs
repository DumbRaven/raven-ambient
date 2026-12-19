/**
 * 「外部播放器」音频抓取的平台分派。
 *
 * 两条路做的事完全一样——**只把外部音乐的电平推给页面**，不把声音拉进我们自己的
 * 音频图（否则环境音会被自己抓回来，形成回环）：
 *
 *   macOS    electron/system-audio-sck.cjs   ScreenCaptureKit，按 App 抓
 *   Windows  electron/system-audio-win.cjs   WASAPI process loopback，按进程树抓
 *
 * 直接沿用当前输出。只有原生模块缺失、系统不支持时，才尝试已安装的
 * VB-Cable / BlackHole 虚拟声卡（见 src/line-in.ts）。拒绝授权时提示用户。
 *
 * 为什么单开一个分派文件而不是在 main.cjs 里写 if：main.cjs 是窗口与生命周期
 * 那一摊，抓取用哪种实现属于细节；而且 require 一个平台不需要的模块会把它依赖的
 * 原生包也拽进来（Windows 上 require SCK 那个包直接抛）。
 */
function attachSystemAudioFor(platform) {
  return platform === 'darwin'
    ? require('./system-audio-sck.cjs').attachSystemAudio
    : require('./system-audio-win.cjs').attachSystemAudio;
}

/** 每次换目标都给这次订阅独立的回信地址，已在队列里的旧消息也不能写到新目标上。 */
function attachSystemAudio({ isMainWindow }) {
  let current = null;
  const native = attachSystemAudioFor(process.platform)({
    isMainWindow: sink => sink === current && isMainWindow(sink.owner),
  });

  function stop(id) {
    if (id !== undefined && current?.id !== id) return;
    current = null;
    native.stop();
  }

  function watch(sender, request) {
    if (!isMainWindow(sender)) return;
    // 旧探针直接发送字符串，保留原始数字电平的响应格式。
    const raw = typeof request === 'string';
    if (!raw && (!Number.isSafeInteger(request?.id) || typeof request.app !== 'string')) return;
    const app = raw ? request : request.app;
    stop();
    const target = {
      id: raw ? undefined : request.id,
      owner: sender,
      app,
      isDestroyed: () => current !== target || sender.isDestroyed(),
      send(channel, payload) {
        if (target.isDestroyed()) return;
        if (channel === 'line:state') target.app = payload.ok ? payload.app ?? app : '';
        if (raw) sender.send(channel, payload);
        else if (channel === 'line:level') sender.send(channel, { id: request.id, level: payload });
        else sender.send(channel, { ...payload, id: request.id });
      },
    };
    current = target;
    native.watch(target, app);
  }

  async function volume(sender, request) {
    const target = current;
    const { id, app, value } = request ?? {};
    if (!isMainWindow(sender) || !Number.isSafeInteger(id)) return;
    let actual = null;
    if (target && target.owner === sender && app && target.app === app &&
        (value === undefined || (Number.isFinite(value) && value >= 0 && value <= 100))) {
      try { actual = await native.volume(app, value); } catch { /* 播放器可能已关闭 */ }
    }
    if (!sender.isDestroyed()) {
      const valid = target && current === target && target.app === app && Number.isFinite(actual);
      sender.send('line:volume-result', { id, value: valid ? actual : null });
    }
  }

  return { watch, stop, volume };
}

module.exports = { attachSystemAudio };
