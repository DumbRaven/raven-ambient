import { tapPlatform } from './audio-tap-bridge.ts';
import { openSystemAudio, type TapReason } from './system-audio.ts';
import { askMicrophone } from './mic-access.ts';
import { nativeAudioPlatform, startNativeWatch, type NativeStart } from './system-audio-bridge.ts';

/** 一个可以拿来当「外部音乐」的音频输入设备。 */
export type InputDevice = { id: string; label: string };

/**
 * 浏览器默认会给麦克风开三项处理：回声消除、降噪、自动增益。
 * 它们会让电平不再线性（实测同一段声音 10 倍音量差只测出 5.86 倍），
 * 而避让包络是靠电平判断「音乐响不响」的，所以必须全部关掉。
 * 这些约束只能在 getUserMedia 时一次传入，事后 applyConstraints 会抛
 * OverconstrainedError，所以这里写成常量，不允许调用方漏传。
 */
export const rawAudio: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
};

/**
 * 虚拟声卡的名字特征——**这是兜底那条路**，不是主路。
 * 不写死设备 id：每台机器上虚拟声卡的 id 都不一样，而且重装驱动会变；
 * 但驱动装好后设备名是固定的，按名字找比按 id 找稳。
 *
 *   Windows ——「CABLE Output (VB-Audio Virtual Cable)」，A+ 版也带同样字样。
 *   macOS   ——「BlackHole 2ch」。2026-12-04 起 mac 的主路是 ScreenCaptureKit
 *              （`src/system-audio-bridge.ts` → `electron/system-audio-sck.cjs`），
 *              不需要任何驱动，也不动系统输出设备；BlackHole 只在 SCK 拿不到
 *              （老系统、权限没开、原生模块缺失）时才用。
 *              早先那版注释说「Mac 上只能走虚拟声卡」，那是 SCK 之前的结论，
 *              已被实测推翻，别再照着它改回去。
 */
export const cablePattern = /cable\s*(output|out)|vb-?audio\s*(virtual\s*)?cable|blackhole/i;

const fallbackName = (index: number) => `音频输入 ${index + 1}`;

/**
 * 列出所有音频输入。
 * 没有拿到录音权限时浏览器会隐藏设备名，这里给出占位名。
 */
export async function listInputs(): Promise<InputDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter(device => device.kind === 'audioinput')
    .map((device, index) => ({ id: device.deviceId, label: device.label || fallbackName(index) }));
}

/**
 * 找出虚拟声卡的输出端点。
 * 优先精确匹配「CABLE Output」，退而求其次接受任何 VB-Audio 的输入端点，
 * 免得用户装的是 A+ 版或者换了驱动包就找不到。
 */
export function findCable(devices: InputDevice[]): InputDevice | undefined {
  /**
   * 先剔掉「Default - …」那条。
   *
   * macOS 的 enumerateDevices 会把当前默认设备再报一条，label 形如
   * `Default - BlackHole 2ch (Virtual)`，而它的 deviceId 就是字面量 `default`。
   * Electron 40 在这台机器上拿 `deviceId: { exact: 'default' }` 去 getUserMedia
   * 会直接抛 `NotFoundError: Requested device not found`（实测），
   * 于是「能找到设备却打不开」，白白退回更差的那条路。
   * 真实设备那条（`BlackHole 2ch (Virtual)`）带的是真 id，必须优先选它。
   */
  const usable = devices.filter(device => device.id && device.id !== 'default' && !/^default\s*-/i.test(device.label));
  const pool = usable.length ? usable : devices;
  const exact = pool.find(device => /cable\s*output|blackhole\s*2ch/i.test(device.label));
  if (exact) return exact;
  return pool.find(device => cablePattern.test(device.label));
}

/**
 * 打开虚拟声卡。
 * 设备写死成「找 CABLE Output」，用户不需要选，也就没有选错的可能。
 * 第一次调用时浏览器还没给权限、设备名是空的，这时先请求一次默认输入拿到权限，
 * 再重新枚举——这是唯一能让 label 显示出来的办法。
 */
export async function openCable(): Promise<MediaStream> {
  const attempt = async () => findCable(await listInputs());
  let target = await attempt();
  if (!target) {
    // 没权限时 label 是空的，先开一次默认设备把权限要下来
    const probe = await navigator.mediaDevices.getUserMedia({ audio: rawAudio, video: false });
    for (const track of probe.getTracks()) track.stop();
    target = await attempt();
  }
  if (!target) throw new DOMException('没有找到虚拟声卡', 'NotFoundError');
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { ...rawAudio, deviceId: { exact: target.id } },
      video: false,
    });
  } catch (error) {
    /**
     * 指定 deviceId 被拒（NotFound / Overconstrained）时退一步用默认设备。
     *
     * 有的环境 enumerateDevices 报出来的 id 和 getUserMedia 认的对不上
     * （典型就是 macOS 那条 `default` 字面量 id）。此时宁可退回系统默认输入，
     * 也好过让上层以为「这台机器根本没装虚拟声卡」而切到更差的路。
     * 只有这两类错误才退；权限被拒（NotAllowedError）要如实抛出。
     */
    const name = (error as { name?: string })?.name;
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return navigator.mediaDevices.getUserMedia({ audio: rawAudio, video: false });
    }
    throw error;
  }
}

/** 一条抓取中的外部音频流，负责开和关，不碰音频图。 */
export class LineIn {
  private stream?: MediaStream;
  /** 当前这条流对应的设备 id。 */
  device = '';
  /**
   * 这一路「外部音乐」是怎么来的。
   *
   *   stream —— 拿到了 MediaStream（虚拟声卡，或者老的 Core Audio tap），
   *             声音进 WebAudio，电平由 audio.ts 的 AnalyserNode 量。
   *   native —— 系统自带的按 App 抓取（mac 的 ScreenCaptureKit、Windows 的
   *             WASAPI process loopback），主进程直接推电平过来，
   *             **没有流、也不进音频图**。这条路上 `open()` 返回 null。
   *   none   —— 没接上。
   *
   * 调用方必须按这个字段决定「接流」还是「接电平」，两者互斥。
   */
  kind: 'stream' | 'native' | 'none' = 'none';
  /** native 那一路的退订函数（关掉或换目标时要调）。 */
  private offNative?: () => void;
  /** native 电平的去处，由 App 接到播放引擎上。 */
  private sink?: (level: number) => void;
  /** 当前正在抓的播放器标识（mac 是 bundle id，Windows 是进程名/AUMID），用来避免同一目标反复重建。 */
  private bundle = '';
  /**
   * 还没接上 native 时收到的重指目标。
   *
   * 冷启动那一刻 `now-playing` 往往先到、`open()` 还在 await，App 的 retarget effect
   * 会在这时跑一次——那会儿 kind 还不是 'native'，直接返回就把这次重指丢了，之后
   * app 字段不再变化，effect 也不会再跑。结果就是「外部音乐模式开着、播放器也在放，
   * 但电平一直是 0」（实测踩到）。所以先记下来，open() 成功后补一次。
   */
  private pendingBundle = '';
  /**
   * 上一次失败的原因，只对 mac 那条路有意义。
   *
   * Windows 的失败都挂在 DOMException 的 name 上（NotAllowedError 之类），
   * mac 那边是主进程报上来的状态名，两种形状硬塞进一个字段只会让调用方两头猜。
   * 所以 mac 的原因单独放这里，由 App 读出来交给设置面板。
   */
  lastReason: TapReason | null = null;

  get active() { return !!this.stream || this.kind === 'native'; }

  /** 把 native 推来的电平交给播放引擎。没有接电平的那条路（流模式）调它无副作用。 */
  forwardTo(sink: (level: number) => void) { this.sink = sink; }

  /**
   * 换一个抓取目标（用户在另一个播放器里开始放歌）。
   *
   * 只在 native 这条路上有意义：流模式下设备是固定的，没有「换个 App」这回事。
   * 目标没变就直接返回，否则每来一次 now-playing 快照都要重建一路抓取，
   * 那样每次切歌都会掉一帧电平。
   */
  async retarget(bundle: string) {
    const next = String(bundle || '');
    if (!next || next === this.bundle) return;
    if (this.kind !== 'native') { this.pendingBundle = next; return; }
    this.pendingBundle = '';
    await this.startNative(next);
  }

  /** 起（或重建）native 那一路。失败时把 off 清掉，免得 close() 里对着旧句柄发 stop。 */
  private async startNative(bundle: string): Promise<NativeStart> {
    this.offNative?.();
    this.offNative = undefined;
    this.bundle = String(bundle || '');
    const result = await startNativeWatch(this.bundle, level => this.sink?.(level));
    if (result.ok) this.offNative = result.off;
    return result;
  }

  /**
   * 接上外部音乐。
   *
   * 两条路，选哪条只看平台，不看设备：
   *   mac   —— 主进程的 Core Audio tap（不需要也没有设备可选）。
   *   其它  —— 虚拟声卡，设备写死成「找 CABLE Output」，调用方不用传。
   *
   * 之所以放在同一个方法里而不是叫 openCable/openTap 两个名字：调用方（App）
   * 关心的是「接上外部音乐」，它不该知道这台机器用哪种方式做到。
   */
  async open(bundle = ''): Promise<MediaStream | null> {
    this.close();
    this.lastReason = null;
    /**
     * 先试系统自带的按 App 抓取：mac 是 ScreenCaptureKit（13+），
     * Windows 是 WASAPI process loopback（10 2004+）。
     * 它比虚拟声卡好三个档次：不用装驱动、不改系统输出、按 App 抓而不会把自己的
     * 环境音也抓回来。只要这条路通，`open()` 返回 null——没有流，电平由主进程推
     * （见 src/system-audio-bridge.ts）。
     *
     * 三种失败分开处理，因为下一步动作完全不同：
     *   denied      —— 用户拒绝了授权，只能请他点「允许」，如实抛出去
     *   missing     —— 原生模块没用上（老系统 / 装包缺文件），落到下面的老路
     *   unsupported —— 没有 preload（探针窗口），同样落到老路
     */
    if (nativeAudioPlatform()) {
      const native = await this.startNative(bundle);
      if (native.ok) {
        this.kind = 'native';
        this.device = '系统音频';
        // 冷启动时 now-playing 比 open() 先到，那次重指存在 pendingBundle 里，这里补上。
        const late = this.pendingBundle;
        this.pendingBundle = '';
        if (late && late !== this.bundle) await this.startNative(late);
        return null;
      }
      if (native.reason === 'denied') {
        this.lastReason = 'denied';
        throw new DOMException('系统拒绝了系统音频权限', 'NotAllowedError');
      }
    }
    if (tapPlatform() === 'darwin') {
      // macOS 上先试虚拟声卡（BlackHole）。系统音频直抓（Core Audio tap）需要
      // 「系统音频录制」授权，而那条授权在 macOS 27 上既不出弹窗、也写不进 TCC 库，
      // 只有从已获授权的终端启动才拿得到数据（详见 docs/macOS-实测记录.md）。
      // 虚拟声卡走普通录音输入权限，系统行为稳定，所以优先它。
      try {
        /**
         * 先请系统问一次麦克风权限。
         *
         * macOS 26 的「麦克风」设置页没有「+」，条目只能由 app 自己请求后产生。
         * 不先要这一下，后面的 getUserMedia 报的是 NotFoundError——系统把设备藏了，
         * 而那个名字会被上层当成「没装声卡」，让用户去重装一个装好的东西。
         */
        if (!(await askMicrophone())) throw new DOMException('系统拒绝了录音权限', 'NotAllowedError');
        const stream = await openCable();
        this.stream = stream;
        this.device = stream.getAudioTracks()[0]?.label ?? 'BlackHole 2ch';
        return stream;
      } catch (error) {
        // 只有「没装虚拟声卡」才退回直抓；权限被拒（NotAllowedError）要如实抛出去，
        // 让上层显示「系统拒绝了录音权限」并允许重试。
        if ((error as { name?: string })?.name !== 'NotFoundError') throw error;
      }
      const result = await openSystemAudio();
      if (!result.ok) {
        this.lastReason = result.reason;
        // 用 DOMException 而不是自定义类：上层已经有一整套按 name 分支的逻辑
        // （isRetriable / lineInError），这里只需给一个它认识的名字。
        // 三种失败里只有「用户能去设置里打开的那个」算可重试。
        const name = result.reason === 'denied' ? 'NotAllowedError' : 'NotFoundError';
        throw new DOMException(result.detail || '系统音频没接上', name);
      }
      this.stream = result.stream;
      // mac 那条路上没有设备：声音是系统级的，不存在「选哪个输入」。
      // 留一个固定的短名，设置面板拿它占位（那边 mac 分支不会显示设备名）。
      this.device = '系统音频';
      // silent 不是失败：流是通的，只是两秒半内没见到非零字节——
      // 播放器暂停着的时候静音才是对的。所以照常返回，只把原因记下来，
      // 让 App 在设置面板里说一句「如果正在播放还没声音，去开权限」。
      if (result.silent) this.lastReason = 'silent';
      return result.stream;
    }
    const stream = await openCable();
    this.stream = stream;
    this.device = stream.getAudioTracks()[0]?.label ?? 'CABLE Output';
    return stream;
  }

  close() {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined;
    this.device = '';
    // native 那条路没有流，关的时候要退订并停主进程的抓取，否则它会一直推电平。
    this.offNative?.();
    this.offNative = undefined;
    this.kind = 'none';
    this.bundle = '';
    this.pendingBundle = '';
  }
}

/**
 * 把浏览器抛出的错误翻成用户能看懂的一句话。
 *
 * ⚠ 只用来填「可重试的失败」——设置面板会把它和「再试一次」并排显示。
 * 「没装虚拟声卡」不在此列：那是常态，重试必然再失败，见下面的 `noCableHint`。
 */
export function lineInError(error: unknown): string {
  const name = (error as { name?: string })?.name;
  if (name === 'NotAllowedError') return '系统拒绝了录音权限';
  if (name === 'NotReadableError') return '虚拟声卡正被别的程序占用';
  if (name === 'OverconstrainedError') return '虚拟声卡不支持这个采样格式';
  const message = (error as { message?: string })?.message;
  return message || '未知原因';
}

/**
 * 这个失败值不值得让用户点「再试一次」。
 *
 * `NotFoundError` 是唯一不可重试的一种：设备根本没装或没插，重试还是同样的结果。
 * 它属于常态而不是故障，所以界面上走「状态说明」那条路（见 SettingsModal 的电表行），
 * 不占用错误块那个带按钮的位置。
 */
export function isRetriable(error: unknown): boolean {
  return (error as { name?: string })?.name !== 'NotFoundError';
}

/**
 * 没有虚拟声卡时的那句状态说明。
 *
 * 一次说完四件事：现在是什么状态、缺什么、还能用什么、补齐之后怎么让它生效。
 * 不能只说「没接上」——那会让用户以为外部音乐整个不可用，而歌名、封面明明都
 * 来自系统媒体会话，与声卡无关。
 *
 * 最后那半句是必须的：这个场景没有「再试一次」按钮（见 `isRetriable`），
 * 不说清楚怎么重连，用户装完声卡就只能对着这句说明发呆。注意措辞是「关掉再
 * 打开这个开关」而不是「按再试一次」——那个按钮在这里不存在。
 */
export function noCableHint(platform?: 'darwin' | 'other'): string {
  // 不直接调 tapPlatform()：这里只是选一句文案，没必要把 IPC 桥拉进来，
  // 而且单测在 node 里跑，没有 navigator 时应当返回 Windows 那句。
  const mac = platform
    ? platform === 'darwin'
    : typeof navigator !== 'undefined' &&
      /mac/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
  return mac
    ? '没接上虚拟声卡（Mac 上要装 BlackHole 2ch）。只有歌名，环境音不会自动避让；装好之后关掉再打开这个开关。'
    : '没接上虚拟声卡（要装 VB-Cable）。只有歌名，环境音不会自动避让；装好之后关掉再打开这个开关。';
}
