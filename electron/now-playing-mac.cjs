// macOS 侧的「外部音乐」后端：把 media-control 的输出翻译成页面认得的快照。
//
// 和 Windows 那边的区别只在数据来源，**协议完全一样**：
// 都是长驻子进程往 stdout 每行写一个 JSON，主进程读行、解析、推给页面。
// 所以 now-playing.cjs 只负责调度，平台差异全收在这个文件里。
//
// 元数据独立于音频电平。识别组件重启时先撤回上一首快照，避免继续显示旧封面。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 官方 arm64_sequoia 包里的 Framework 最低系统为 macOS 15（Darwin 24）。
// 旧系统或内置组件故障时，保留用户已安装的兼容版。Finder 启动时不能依赖 PATH。
function availableTools() {
  const candidates = [
    '/opt/homebrew/bin/media-control',
    '/usr/local/bin/media-control',
    '/opt/local/bin/media-control',
    path.join(os.homedir(), '.local', 'bin', 'media-control'),
  ];
  if (process.resourcesPath && process.arch === 'arm64' && Number(os.release().split('.')[0]) >= 24) {
    candidates.unshift(path.join(process.resourcesPath, 'media-control', 'bin', 'media-control'));
  }
  return candidates.filter(file => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  });
}

function toolPath() {
  return availableTools()[0] || '';
}

/** 一次快照的初始态，字段与 Windows 侧、与 src/now-playing.ts 完全一致。 */
const EMPTY_STATUS = 'None';

/**
 * 把 media-control 的一条输出收成页面用的快照。
 *
 * 两种形状都要认：`get` 是平铺的 payload，`stream` 外面裹了一层 `{diff, payload}`。
 * 统一用 `raw.payload ?? raw` 提取，少一个分支。
 */
function parseLine(line) {
  let raw;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  // 数组也必须是残缺的：typeof [] === 'object' 会漏过下面那道检查，
  // 然后被当成「一条什么都没有的快照」推给页面，把正在显示的封面清空。
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw.payload && typeof raw.payload === 'object' ? raw.payload : raw;
  if (Array.isArray(data)) return null;

  const text = (value) => (typeof value === 'string' ? value : '');
  const title = text(data.title);
  const playing = data.playing === true;

  // status 只有三种：有标题且在放 / 有标题但暂停 / 没标题。
  // 页面用 status === 'Playing' 反推 playing（见 src/now-playing.ts），
  // 所以这里的取值必须与 Windows 侧那四个字母完全对上。
  const status = title ? (playing ? 'Playing' : 'Paused') : EMPTY_STATUS;

  // 封面在 media-control 里是裸 base64 + 单独的 MIME 字段，
  // 而页面只接受 data URL（src/now-playing.ts 的 parseNowPlaying 会校验前缀）。
  const artwork = text(data.artworkData);
  const mime = text(data.artworkMimeType) || 'image/jpeg';
  const cover = artwork ? `data:${mime};base64,${artwork}` : '';

  return {
    // macOS 给的是 bundle id（com.spotify.client）。显示名的映射在
    // src/now-playing.ts 里做，这里只传原始标识，别在两个地方各写一份。
    app: text(data.bundleIdentifier),
    title,
    artist: text(data.artist),
    album: text(data.album),
    status,
    playing: status === 'Playing',
    cover,
  };
}

/** 动作名到 media-control 子命令的映射。页面发的是 MediaAction 那三个值。 */
const ACTIONS = {
  toggle: 'toggle-play-pause',
  // 页面历史上也发过 'prev'（见 NowPlaying.cs 的注释），这里两个都收。
  previous: 'previous-track',
  prev: 'previous-track',
  next: 'next-track',
};

class MacBackend {
  constructor() {
    /** 长驻的 stream 进程。null 表示没起来。 */
    this.child = null;
    this.tool = '';
    this.retry = null;
    this.failures = 0;
    this.buffer = '';
    /** 上一次推出去的快照里那几个「换歌才会变」的字段，用来跳过重复推送。 */
    this.signature = '';
    /**
     * 上一张封面，以及它属于哪首（`app\u0000title`）。
     *
     * 为什么需要记：系统会**反复**给同一条消息，其中一部分不带封面（它只在
     * 第一次拿到元数据时附带 artwork，之后刷进度就不带了）。如果不留底，
     * 「带封面」→「不带封面」两条会连着推两次，唱盘中心的封面被清掉，
     * 肉眼看到的是封面先出现、几秒后消失。真机实测就是这样：稳定 8 秒后突然变空。
     */
    this.lastCover = '';
    this.lastKey = '';
    /** @type {((payload: object) => void) | null} */
    this.emit = null;
  }

  start(emit) {
    this.emit = emit;
    if (this.child || this.retry) return true;
    const tools = availableTools();
    if (!tools.length) return false;
    this.tool = tools[this.failures % tools.length];
    let child;
    try {
      // 全量字段便于重连后恢复，切歌时合并 200ms 内的连续通知。
      child = spawn(this.tool, ['stream', '--no-diff', '--debounce=200'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      this.reconnect();
      return false;
    }
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.child === child) this.consume(chunk);
    });
    // 关开关后旧进程的 exit 仍会到达，必须按实例认领。
    const disconnected = () => {
      if (this.child !== child) return;
      this.child = null;
      this.reconnect();
    };
    child.once('error', disconnected);
    child.once('exit', disconnected);
    return true;
  }

  reconnect() {
    this.resetSnapshot();
    this.failures++;
    const delay = Math.min(30000, this.failures * 1500);
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.emit) this.start(this.emit);
    }, delay);
    this.retry.unref?.();
    this.emit?.({ ...parseLine('{}'), metadataError: 'unavailable' });
  }

  consume(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      // stream 用 JSON null 表示会话撤销，不能把上一首歌留在唱盘上。
      const payload = parseLine(line === 'null' ? '{}' : line);
      if (!payload) continue;
      this.failures = 0;

      // 封面留底：同一条消息反复推时，后面几条可能不带 artwork。
      // 同一首歌里「有封面」不能被后一条「没封面」抹掉（那会让唱盘中心闪一下变空）。
      // 换歌（key 变了）时才允许把底丢掉，重新等新封面。
      const key = `${payload.app}\u0000${payload.title}`;
      if (key !== this.lastKey) {
        this.lastKey = key;
        this.lastCover = payload.cover;
      } else if (payload.cover) {
        this.lastCover = payload.cover;
      } else if (this.lastCover) {
        payload.cover = this.lastCover;
      }

      // stream 会跟着播放进度反复吐同一首歌。只有真的换了歌（或放/暂停变了）
      // 才往页面推——否则页面每 200ms 重算一次碟面配色，白白掉帧。
      //
      // **封面长度必须进签名**（2026-11-28 真机抓到的 bug）：系统是分两步给的，
      // 先给歌名歌手，几百毫秒后才补上封面。如果签名只看文字字段，第二条「带封面」
      // 的消息与第一条签名相同，会被这里直接跳过——页面永远拿不到封面，唱盘中心
      // 只剩一块纯色。症状是「有时有封面、有时没有」，取决于两条消息哪条先到。
      // 放长度而不是整串 base64：封面几万到几 MB，塞进签名会让每次比较都搬一大段字符串。
      const signature = [
        payload.app, payload.title, payload.artist, payload.album, payload.status, String(payload.cover.length),
      ].join('\u0000');
      if (signature === this.signature) continue;
      this.signature = signature;
      if (this.emit) this.emit(payload);
    }
    // 万一有播放器吐了超长行（封面 base64 可能几 MB），别让 buffer 无限涨。
    if (this.buffer.length > 24 * 1024 * 1024) this.buffer = '';
  }

  /**
   * 把动作交给外部播放器。
   *
   * 和 Windows 那边不一样：Windows 是往长驻进程的 stdin 写一行，
   * 而 media-control 是「一条命令一个进程」。每次起一个 perl 进程大约几十毫秒，
   * 连按两下会有轻微迟滞，但 mac 上没有更强的办法，也就这样了。
   */
  send(action) {
    const command = ACTIONS[action];
    if (!command) return false;
    const tool = this.child && this.tool;
    if (!tool) return false;
    try {
      const child = spawn(tool, [command], { stdio: 'ignore' });
      child.on('error', () => undefined);
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  stop() {
    clearTimeout(this.retry);
    this.retry = null;
    this.failures = 0;
    this.emit = null;
    this.tool = '';
    if (this.child) {
      const child = this.child;
      this.child = null;
      try { child.kill(); } catch { /* 已经退了 */ }
    }
    this.resetSnapshot();
  }

  resetSnapshot() {
    this.buffer = '';
    this.signature = '';
    // 停掉时把封面底也丢掉：下次重新起来应当按当前这首歌重新等封面，
    // 而不是拿上一次会话留下的那张（可能已经不是同一首了）。
    this.lastCover = '';
    this.lastKey = '';
  }
}

module.exports = { MacBackend, parseLine, toolPath };
