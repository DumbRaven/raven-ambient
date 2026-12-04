/**
 * 「外部播放器」音频抓取的平台分派。
 *
 * 两条路做的事完全一样——**只把外部音乐的电平推给页面**，不把声音拉进我们自己的
 * 音频图（否则环境音会被自己抓回来，形成回环）：
 *
 *   macOS    electron/system-audio-sck.cjs   ScreenCaptureKit，按 App 抓
 *   Windows  electron/system-audio-win.cjs   WASAPI process loopback，按进程树抓
 *
 * 都是系统自带能力，都不需要装驱动、不改系统输出设备。二者失败时才退回
 * VB-Cable / BlackHole 虚拟声卡（见 src/line-in.ts）。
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

module.exports = {
  attachSystemAudio: (options) => attachSystemAudioFor(process.platform)(options),
};
