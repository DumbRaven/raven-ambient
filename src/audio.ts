import { type Mix, type Track } from './model.ts';
import { DuckEnvelope, duckGain, duckProfile } from './ducking.ts';
import { readAsset } from './storage.ts';
import { AudioBufferCache } from './audio-buffer-cache.ts';
import { loudnessGain, measureLevel } from './loudness.ts';

type Voice = { source: AudioBufferSourceNode; gain: GainNode; duck: GainNode; filter: BiquadFilterNode; pan: StereoPannerNode; clip: WaveShaperNode; envelope: DuckEnvelope; coverId?: string; depth: number; loudness: number };/** 一块唱盘：一个音频元素加它自己的音量，两块交替用来做切歌过渡。 */
type Deck = { el: HTMLAudioElement; gain: GainNode; level: number; url?: string; owner?: number };
export type AudioStatus = { playing: boolean; musicPlaying: boolean; ducked: boolean; level: number; currentTime: number; duration: number; lineInput: number; lineLive: boolean; ambientIds: string[] };
/**
 * 两端原生电平的判定门限。
 *
 * 不用 lineFloor 那套自适应：抓的是某个 App 的音轨，静音时就是零帧（实测），
 * 没有回环底噪可校准。
 * 这组数字来自 Mac 实测——网易云中位 -34.8dB（约 0.018 RMS）、静音 0 帧，
 * 所以 0.004 落在两者之间很宽的空档里，不会误触发也不会漏触发。
 */
const SCK_THRESHOLD = 0.004;
const SCK_HYSTERESIS = 0.0016;

const initialStatus: AudioStatus = { playing: false, musicPlaying: false, ducked: false, level: 0, currentTime: 0, duration: 0, lineInput: 0, lineLive: false, ambientIds: [] };

/**
 * 每一路环境音自己的软限幅曲线。
 *
 * 为什么要单独一路限幅：用户上传的素材可能是「峰值已经贴着 0 dB、RMS 只有 -38 dB」
 * 这种动态极大的东西。归一化把响度补了 12 dB 之后，峰值会冲到 +12 dB，
 * 只在总线上限幅的话，压得太狠会把音乐一起带下去。
 *
 * 曲线是软的：|x| < 0.7 原样通过，之后慢慢压弯，到 1.0 附近才收住。
 * 也就是说，正常音量完全不变，只有过界的瞬态被削，听感上不会变成「糊」。
 */
/** 曲线只跟形状有关，算一次就够，不必每建一路声部重算一遍。 */
let clipCurve: Float32Array<ArrayBuffer> | undefined;

/**
 * 软限幅曲线：拐点（70% 满幅）之前原样通过，之后用 tanh 压弯。
 *
 * 为什么不用硬切：硬切在过界处产生大量奇次谐波，听感是「劈」的一下；
 * tanh 保留一点圆润的谐波，过界时只是变厚，不会变成噪音。
 * 曲线只跟形状有关，所以算一次就缓存——不必每建一路声部重算一遍。
 */
function softClipCurve(): Float32Array<ArrayBuffer> {
  if (clipCurve) return clipCurve;
  const size = 2048;
  const curve = new Float32Array(new ArrayBuffer(size * 4));
  const knee = 0.7;
  for (let index = 0; index < size; index += 1) {
    const x = (index / (size - 1)) * 2 - 1;
    const magnitude = Math.abs(x);
    // 拐点之后按 tanh 压弯，保留一点奇次谐波，比硬切自然得多
    const shaped = magnitude <= knee ? magnitude : knee + (1 - knee) * Math.tanh((magnitude - knee) / (1 - knee));
    curve[index] = Math.sign(x) * shaped;
  }
  clipCurve = curve;
  return curve;
}

export class AmbientEngine {
  private ctx?: AudioContext;
  private master?: GainNode;
  private ambient?: GainNode;
  private musicGain?: GainNode;
  private analyser?: AnalyserNode;
  private samples?: Float32Array<ArrayBuffer>;
  private decks: Deck[] = [];
  private activeDeck = 0;
  /** 兼容的虚拟声卡输入和本地音乐共用音乐音量。 */
  private lineGain?: GainNode;
  private lineAnalyser?: AnalyserNode;
  private lineSamples?: Float32Array<ArrayBuffer>;
  private lineSource?: MediaStreamAudioSourceNode;
  private lineLevel = 0;
  /**
   * 原生模式下的外部电平（原始 RMS，不是 0~1 的显示值）。
   *
   * 和 lineSource 是互斥的两条路：有流就没有这个，有这个就没有流。
   * 分成两份而不是统一一个字段，是因为量纲来源不同（一份自己算、一份主进程推），
   * 混在一起排查时会分不清「没声音」和「没收到消息」。
   */
  private extRms = 0;
  private externalAt = 0;
  private extLive = false;
  /** 每拍测到的原始 RMS，给界面画波形。status 是节流后给 React 的，不够新。 */
  private live = 0;
  /**
   * 环境音的叠加补偿系数。
   *
   * 几条互不相关的声音叠在一起，响度按根号长：四路并联比单路响一倍。
   * 一到三路是很常见的用法，量过不会撞上限幅器，所以这一段原样不动——
   * 用户把某一路推到 200%，就该结结实实地听到它变响。
   * 超过三路才按 sqrt(3/路数) 折回去：八路全推 200% 时总线会顶到限幅器，
   * 表现为「环境音加得越多，音乐反而越小」。
   */
  private ambientScale = 1;
  /**
   * 外部音乐的底噪追踪值。
   *
   * 本地唱片的 RMS 是我们自己放出来的，绝对值稳定，硬编码 0.011 就够了。
   * 但 CABLE 抓回来的是「别人播放器的音量 × 系统音量」，同一首歌在不同机器上
   * 能差出二三十 dB，拿固定阈值判断必然失灵。
   *
   * 做法是双端追踪：内部音量在响时只往下记最小值（有 2 秒的下降时延，
   * 免得音乐一起播就把底噪定高），长期没声音时慢慢往上抬（避免一次巧合锁死在过低的值）。
   * 外部音乐要高出底噪一截，才算「在响」。
   */
  private lineFloor = 0;
  /** 底噪下降时延：从内部开始出声算起，等这么久才允许刷新底噪。 */
  private floorSettleAt = 0;
  private voices = new Map<string, Voice>();
  private buffers = new AudioBufferCache();
  private loading = new Map<string, Promise<AudioBuffer>>();
  private timer?: ReturnType<typeof setInterval>;
  private mix?: Mix;
  private revision = 0;
  private musicRevision = 0;
  private musicAbort?: AbortController;
  private transitionTimer?: ReturnType<typeof setTimeout>;
  private lastEmitted?: AudioStatus;
  private lastEmissionAt = -Infinity;
  private status: AudioStatus = { ...initialStatus };
  private listeners = new Set<(status: AudioStatus) => void>();
  private endedListeners = new Set<() => void>();
  /**
   * 试听：一个独立的声音，不占主唱盘、不进切歌过渡、也不改「现在在放哪一首」。
   * 之所以不复用唱盘，是因为试听要能随时掐掉，掐掉之后正在放的那首还得原样接着走。
   */
  private previewEl?: HTMLAudioElement;
  private previewSource?: MediaElementAudioSourceNode;
  private previewGain?: GainNode;
  private previewUrl?: string;
  private previewTimer?: ReturnType<typeof setTimeout>;
  /** stopPreview 收尾那 120ms 的定时器，dispose 时要能全部取消。 */
  private cleanups = new Set<ReturnType<typeof setTimeout>>();
  private previewEnded = new Set<() => void>();
  /** 订阅「某几张环境音起不来了」。 */
  private ambientLost = new Set<(lost: Track[]) => void>();
  private destroyed = false;

  subscribe(listener: (status: AudioStatus) => void) { this.listeners.add(listener); listener({ ...this.status }); return () => { this.listeners.delete(listener); }; }
  onMusicEnded(listener: () => void) { this.endedListeners.add(listener); return () => { this.endedListeners.delete(listener); }; }
  onPreviewEnded(listener: () => void) { this.previewEnded.add(listener); return () => { this.previewEnded.delete(listener); }; }
  /**
   * 某几张环境音起不来了（文件被删、解码失败）。
   *
   * 单独一条通道而不是复用 onError：onError 的语义是「这次播放整体失败了」，
   * 而这里是「大部分照响，只有这几张没了」——两者的处理完全不同。
   */
  onAmbientLost(listener: (lost: Track[]) => void) { this.ambientLost.add(listener); return () => { this.ambientLost.delete(listener); }; }
    /** 把状态推给房间。200ms 节流在 tick 里做，这里不做——需要「立刻」的地方（暂停、断开外部输入）直接调。 */
  private emit() {
    const previous = this.lastEmitted, next = this.status, now = this.ctx?.currentTime ?? 0;
    if (previous && (Object.keys(next) as (keyof AudioStatus)[]).every(key => previous[key] === next[key])) return;
    // 这些字段一变就必须立刻推给界面，不能被 200ms 节流吞掉：
    // lineLive 决定「外部音乐」卡片显不显示，ducked 决定文案，漏一次界面就卡在旧状态。
    const changed = !previous
      || previous.playing !== next.playing
      || previous.musicPlaying !== next.musicPlaying
      || previous.ducked !== next.ducked
      || previous.duration !== next.duration
      || previous.lineLive !== next.lineLive;
    if (!changed && now >= this.lastEmissionAt && now - this.lastEmissionAt < 0.2) return;
    this.lastEmitted = { ...next }; this.lastEmissionAt = now;
    for (const listener of this.listeners) listener({ ...next });
  }
  /**
   * 建 AudioContext 与整条信号链。只做一次，重复调用直接返回。
   *
   * 总线顺序是有讲究的：master(0.65) → 限幅器 → 扬声器。
   * 限幅参数（threshold -9dB / ratio 12）是给「环境音叠了七八路 + 音乐」留的余量，
   * 正常音量走不到它，只有瞬态被削——所以听起来不会糊。
   *
   * 两块唱盘：一块在响时另一块在后台把下一首准备好，过渡时只推音量，
   * 声音不断。这是「切歌不卡」的前提，不是随手写的两份。
   */
  private init() {
    if (this.destroyed) throw new Error('播放器已关闭。');
    if (this.ctx) return;
    const ctx = this.ctx = new AudioContext();
    this.master = ctx.createGain(); this.master.gain.value = 0.65;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -9; limiter.knee.value = 12; limiter.ratio.value = 12; limiter.attack.value = 0.005; limiter.release.value = 0.25;
    this.master.connect(limiter).connect(ctx.destination);
    this.ambient = ctx.createGain(); this.ambient.connect(this.master);
    this.musicGain = ctx.createGain(); this.musicGain.gain.value = 0.65;
    this.analyser = ctx.createAnalyser(); this.analyser.fftSize = 1024;
    this.samples = new Float32Array(this.analyser.fftSize);
    this.musicGain.connect(this.analyser).connect(this.master);
    // 外部音乐单独一条线，但和本地音乐用同一把尺子：都乘「音乐总音量」。
    // 以前这里是 1.0 满幅直通，比本地音乐响一倍，环境音被压得几乎听不见。
    this.lineGain = ctx.createGain(); this.lineGain.gain.value = 0.65;
    this.lineAnalyser = ctx.createAnalyser(); this.lineAnalyser.fftSize = 1024;
    this.lineSamples = new Float32Array(this.lineAnalyser.fftSize);
    this.lineGain.connect(this.master);
    // 两块唱盘：一块在响时，另一块在后台把下一首准备好，过渡时只推音量，声音不断
    this.decks = [0, 1].map(() => {
      const el = new Audio(); el.preload = 'metadata';
      const gain = ctx.createGain(); gain.gain.value = 0;
      ctx.createMediaElementSource(el).connect(gain).connect(this.musicGain!);
      const deck: Deck = { el, gain, level: 0 };
      // 唱盘的四个事件（ended/pause/play/error）只认「当前活跃的那块」：
      // 后台那块也在正常加载，它的状态变化不是用户听到的声音变化。
      const isActive = () => this.decks[this.activeDeck] === deck;
      el.addEventListener('ended', () => { if (!isActive()) return; this.status.musicPlaying = false; this.tick(); for (const listener of this.endedListeners) listener(); });
      el.addEventListener('pause', () => { if (!isActive() || el.paused === false) return; this.status.musicPlaying = false; this.tick(); });
      el.addEventListener('play', () => { if (!isActive() || el.paused === true) return; this.status.musicPlaying = true; this.tick(); });
      el.addEventListener('error', () => { if (!isActive()) return; this.status.musicPlaying = false; this.tick(); });
      return deck;
    });
  }
  private get music(): HTMLAudioElement | undefined { return this.decks[this.activeDeck]?.el; }
  private get spareDeck(): Deck | undefined { return this.decks[1 - this.activeDeck]; }
  /**
   * 接上外部音乐（虚拟声卡抓来的流）。它和本地音乐共用音乐音量与避让分析，
   * 所以接上之后避让会自动按「外部音乐有多响」来压环境音。
   */
  attachLineIn(stream: MediaStream, monitor = true) {
    this.init();
    // 只在真的要换流时断开旧的，别每次接流都把正在跑的环境音重启一遍
    if (this.lineSource) this.detachLineIn();
    // 用户没播过本地音乐时 AudioContext 可能还挂着 suspended，抓进来的流不会出声
    void this.ctx!.resume().catch(() => undefined);
    this.lineSource = this.ctx!.createMediaStreamSource(stream);
    // 只有虚拟声卡需要回放。系统输出的副本只做分析，避免叠音。
    if (monitor) this.lineSource.connect(this.lineGain!);
    this.lineSource.connect(this.lineAnalyser!);
    /**
     * 设备被拔掉、或者被别的程序抢走时，track 会自己走到 ended，
     * 但 `this.lineSource` 仍然在——于是 status.lineLive 一直是 true，
     * 界面上那块「外部音乐」一直显示已接上，而实际上一点声音都没有。
     *
     * 这里把源断开、清掉，让下一次 tick 把 lineLive 写成 false。
     * 不动 revision（那是混音代次，跟外部输入没关系，见 detachLineIn 的注释）。
     */
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (this.lineSource?.mediaStream !== stream) return;
        this.detachLineIn();
      });
    }
    this.tick();
  }
  detachLineIn() {
    const had = !!this.lineSource;
    // 注意：这里不能动 this.revision。
    // revision 是「混音启动」代次，engine.start() 拿它判断自己是否还有效；
    // 断开一条外部输入跟环境音要不要继续加载毫无关系，作废了会把正在解码的
    // 环境音一起取消掉，表现就是「接了外部音乐之后环境音再也不响了」。
    this.lineSource?.disconnect();
    this.lineSource = undefined;
    this.lineLevel = 0;
    this.tick();
    // tick 里 emit 有 200ms 节流，而断开后不再需要定时器，
    // 这一下如果被节流吞掉，界面上的电平条会一直留着。这里强制发一次。
    if (had) { this.lastEmitted = undefined; this.emit(); }
  }

  /**
   * 接上外部电平（原生模式）。
   *
   * 与 attachLineIn 的区别：这里没有流、不进音频图。外部音乐本来就由别的 App
   * 直接放给扬声器，我们只借它的音量数字做避让判断，所以不重复出声、也不回环。
   */
  attachExternalLevel() {
    this.init();
    this.extLive = true;
    this.extRms = 0;
    this.tick();
  }

  /** 主进程推来的电平。非有限值按 0 处理，别让一个 NaN 把包络永久粘住。 */
  setExternalLevel(level: number) {
    if (!this.extLive) return;
    this.externalAt = performance.now();
    this.extRms = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    // 这里不主动 tick：主进程 90ms 推一次，tick 自己按 80ms 跑着，足够了。
    // 主动 tick 只会把 emit 的节流撑爆，反而更卡。
  }

  detachExternalLevel() {
    const had = this.extLive;
    this.extLive = false;
    this.extRms = 0;
    this.tick();
    if (had) { this.lastEmitted = undefined; this.emit(); }
  }
  /**
   * 正在响的那个声音的原始 RMS，给播放卡上的实时波形用。
   *
   * 外部音乐模式下就是虚拟声卡那一路，否则是本地音乐——
   * 波形要代表「用户此刻听到的主导声音」，而不是固定的某一路。
   * 不走 status：那是 200ms 才推一次的节流数据，波形要每帧都新鲜。
   */
  get liveLevel() {
    return this.live;
  }
  /**
   * 200ms 一拍：量电平、算避让、推状态。
   *
   * 电平取的是**用户此刻真正听到的主导声音**——接了外部音乐就以外部电平为准，
   * 否则用本地音乐。避让要跟的是「音乐有多响」，不是固定的某一路。
   * 真正每帧都要的波形不走这里，走 liveLevel getter。
   */
  private tick() {
    if (!this.ctx || !this.analyser || !this.samples) return;
    this.analyser.getFloatTimeDomainData(this.samples);
    const localRms = Math.sqrt(this.samples.reduce((sum, n) => sum + n * n, 0) / this.samples.length);
    // 接了外部音乐就以它为准：避让要跟的是「用户真正在听的音乐」有多响
    let lineRms = 0;
    if (this.lineSource && this.lineAnalyser && this.lineSamples) {
      this.lineAnalyser.getFloatTimeDomainData(this.lineSamples);
      lineRms = Math.sqrt(this.lineSamples.reduce((sum, n) => sum + n * n, 0) / this.lineSamples.length);
    }
    // 主进程异常中断时也要放开避让，防止最后一帧响度一直留在包络里。
    if (this.extLive && this.extRms && performance.now() - this.externalAt > 1800) this.extRms = 0;
    const extRms = this.lineSource ? lineRms : this.extRms;
    const external = !!this.lineSource || this.extLive;
    this.lineLevel = Math.min(1, extRms * 5);
    this.status.lineInput = this.lineLevel;
    this.status.lineLive = external;
    // 校准：环境音自己在响、而外部没有音乐时，回环里的电平就是这台机器「安静」的样子。
    if (!this.lineSource) {
      this.lineFloor = 0;
      this.floorSettleAt = 0;
    } else if (localRms * ((this.mix?.musicVolume ?? 70) / 100) > 0.004) {
      const seconds = this.ctx.currentTime;
      if (this.floorSettleAt === 0) this.floorSettleAt = seconds + 2;
      if (seconds > this.floorSettleAt) {
        const sample = lineRms * 0.75;
        this.lineFloor = this.lineFloor === 0 ? sample : Math.min(this.lineFloor, sample);
      }
    } else if (localRms < 0.0005) {
      // 环境音也停了：这一次的观测不可信（回环里可能全是音乐），只把下降时延作废，
      // 底噪本身保持不动。既不往上抬（会把门限推到永远不触发），也不往下记。
      this.floorSettleAt = 0;
    }
    // 外部音乐要高出底噪一截才算「在响」；下限 0.011 保证环境音很轻时判定依然灵敏。
    const lineFloor = Math.max(this.lineFloor * 1.8, 0.011);
    const rms = external ? extRms : localRms;
    const now = this.ctx.currentTime;
    const playing = this.status.musicPlaying || external;
    const enabled = this.mix?.ducking ?? true;
    // 每个声部按自己的封面手感独立推进包络，互不影响
    let deepest = 0;
    for (const voice of this.voices.values()) {
      const profile = duckProfile(voice.coverId, voice.depth);
      // 外部音乐模式下，门限拉到校准值：底噪抬高时固定阈值会永远不触发
      /**
       * 门限分三种情形，别合并：
       *   回环（虚拟声卡 / tap）—— 跟校准出来的 lineFloor，底噪随机器状态变
       *   原生电平 —— 固定门限，实测静音是零帧、有声至少 0.018 RMS，中间空档很宽
       *   本地音乐 —— 用封面自带的手感 profile
       */
      const tuned = this.lineSource
        ? { ...profile, threshold: lineFloor, hysteresis: lineFloor * 0.22 }
        : this.extLive
          ? { ...profile, threshold: SCK_THRESHOLD, hysteresis: SCK_HYSTERESIS }
          : profile;
      const level = voice.envelope.step(rms, now, playing, enabled, tuned);
      if (level > deepest) deepest = level;
      voice.duck.gain.setTargetAtTime(duckGain(level, voice.depth), now, 0.04);
    }
    // 只要有任一声部在避让，界面上就显示「轻轻退后」
    const ducked = deepest > 0.02;
    this.status.ducked = ducked;
    this.status.level = Math.min(1, rms * 5);
    // 波形用的是「原始 RMS」，不是被撑大过的那份。外部模式下 rms 来自当前采集源。
    this.live = rms;
    this.status.currentTime = this.music?.currentTime ?? 0;
    this.status.duration = Number.isFinite(this.music?.duration) ? this.music!.duration : 0;
    this.emit();
    const needsTick = !this.destroyed && (playing || external || [...this.voices.values()].some(voice => voice.envelope.active));
    if (needsTick && this.timer === undefined) this.timer = setInterval(() => this.tick(), 80);
    if (!needsTick && this.timer !== undefined) { clearInterval(this.timer); this.timer = undefined; }
  }
  /**
   * 启动环境音。两件事必须同时成立：够快（并发解码）＋ 一张坏文件不连累其它。
   *
   * 解码并发上限 3：串行要 8 秒，用户等了半天没声音就以为功能坏了；
   * 再高会让主线程的 decodeAudioData 把 UI 拖住。
   */
  async start(mix: Mix) {
    this.init();
    const revision = ++this.revision;
    const valid = () => !this.destroyed && revision === this.revision;
    try {
      await this.ctx!.resume();
      if (!valid()) return;
      this.setMix(mix);
      // 并发解码（上限 3）：串行要 8 秒，用户等了半天没声音就以为功能坏了。
      // 已有声部无需重新解码，所以热路径上这里通常是空数组。
      const pending = mix.tracks.filter(t => t.enabled && !this.voices.has(t.id));
      const buffers: { track: Track; buffer: AudioBuffer }[] = [];
      /**
       * 解码失败的那些。
       *
       * 原来这里没有任何缓冲：`Promise.all([lane(), lane(), lane()])` 里任意一条
       * 抛出来，整段就落到下面那个 catch，而 catch 第一句是 `stopAmbience()`——
       * 一张环境音的文件没了，另外七张也跟着停。
       *
       * 这跟音乐那一路是同一类错误：**一个坏文件不该把整间屋子关掉**。
       * 现在坏掉的单独跳过、记进 failures 交给播放器提示，其它照常起。
       */
      const failures: unknown[] = [];
      /** 起不来的那几张，用来告诉用户「哪张没了」。 */
      const lost: Track[] = [];
      /** 一条解码通道。三条并发跑，谁先空出来谁接下一张。 */
      const lane = async () => {
        for (let next = pending.shift(); next; next = pending.shift()) {
          try {
            const buffer = await this.getBuffer(next);
            if (!valid()) return;
            buffers.push({ track: next, buffer });
          } catch (error) {
            if (!valid()) return;
            failures.push(error);
            lost.push(next);
          }
        }
      };
      await Promise.all([lane(), lane(), lane()]);
      if (!valid()) return;
      for (const { track, buffer } of buffers) {
        if (this.voices.has(track.id)) continue;
        const ctx = this.ctx!;
        const source = ctx.createBufferSource(); source.buffer = buffer; source.loop = true;
        const gain = ctx.createGain(), duck = ctx.createGain(), filter = ctx.createBiquadFilter(), pan = ctx.createStereoPanner(), clip = ctx.createWaveShaper();
        gain.gain.value = 0; filter.type = 'lowpass'; filter.Q.value = 0.4;
        duck.gain.value = 1;
        // 限幅放在音量之后：补上来的那 12 dB 增益全在这里被削平，总线上就不会再顶。
        clip.curve = softClipCurve(); clip.oversample = '2x';
        source.connect(filter).connect(pan).connect(gain).connect(clip).connect(duck).connect(this.ambient!);
        source.start();
        this.voices.set(track.id, { source, gain, duck, filter, pan, clip, envelope: new DuckEnvelope(), coverId: track.coverId, depth: track.duckDepth, loudness: loudnessGain(measureLevel(buffer)) });
      }
      this.status.playing = this.voices.size > 0;
      // 光有 playing 不够：它是引擎级语义（「有任意一路在响」），
      // 而界面要回答的是「**这一张**在响吗」。三张环境音坏了一张时，
      // playing 仍是 true，那张坏的封套照样转、队列里照样写「循环叠加」，
      // 用户以为它在响、只是听不见。所以把真正起了声部的 id 一起报上去。
      this.status.ambientIds = [...this.voices.keys()];
      this.setMix(this.mix ?? mix); this.tick();
      // 一张都起不来才算整体失败，往上抛让调用方整段停掉。
      //
      // 只坏了一部分就不抛：已经起来的那些照响。抛出去会让 player 认为
      // 「环境音整体失败了」而提前 return——音乐也跟着不响了，
      // 明明只是三张环境音里坏了一张。
      //
      // 但也**不能**静默跳过：坏掉的是哪几张要告诉用户，
      // 走 onAmbientLost 单独报，不跟「整体失败」混在一起。
      if (failures.length) {
        if (!this.voices.size) throw failures[0];
        for (const listener of this.ambientLost) listener(lost);
      }
    } catch (error) { if (valid()) { this.stopAmbience(); throw error; } }
  }
  /** 停掉全部环境音。++revision 是关键：正在解码的那批回来时会发现代次变了，自己作废。 */
  stopAmbience() {
    ++this.revision;
    for (const voice of this.voices.values()) { voice.source.stop(); voice.source.disconnect(); voice.gain.disconnect(); voice.duck.disconnect(); voice.filter.disconnect(); voice.pan.disconnect(); voice.clip.disconnect(); }
    this.voices.clear(); this.status.playing = false; this.status.ducked = false; this.status.ambientIds = []; this.tick(); this.emit();
  }
    /** 全停。顺序不能反：先环境音再音乐——反过来时音乐那声「咔」会被环境音的收尾盖住。 */
  stopAll() { this.stopAmbience(); this.pauseMusic(); }
  /** 调度器一接到新意图就取消旧加载，不必等串行队列轮到新任务。 */
  cancelPending() { ++this.revision; this.cancelMusicWork(); }
  /**
   * 音乐的「取消 / 开新工 / 判有效」三件套，靠 musicRevision 做代次。
   *
   * 为什么不复用 revision：那是环境音的代次。音乐换歌不该把正在解码的环境音一起取消。
   * AbortController 是为了让挂住的 fetch/decode 能真的中断，不靠回来看见代次才早退。
   */
  private cancelMusicWork() { ++this.musicRevision; this.musicAbort?.abort(); this.musicAbort = undefined; }
    /** 开一次新的音乐操作。旧的那个先作废（abort），拿到自己的代次号和 signal。 */
  private beginMusicWork() { this.cancelMusicWork(); this.musicAbort = new AbortController(); return { revision: this.musicRevision, signal: this.musicAbort.signal }; }
    /** 这次音乐操作还算数吗。两处 await 之间用户可能又点了一次，每次 await 回来都要过一遍。 */
  private musicValid(revision: number) { return !this.destroyed && revision === this.musicRevision; }
  private clearTransition() { clearTimeout(this.transitionTimer); this.transitionTimer = undefined; }
  /** 把一块唱盘推到静音并停住。用 setValueAtTime 而不是线性斜坡，是要它立刻生效（过渡时由调用方自己铺斜坡）。 */
  private silence(deck: Deck) {
    deck.level = 0; deck.gain.gain.cancelScheduledValues(0); deck.gain.gain.setValueAtTime(0, this.ctx!.currentTime); deck.el.pause();
  }
  /**
   * 把混音参数铺到整条链上。参数没变也会被调，所有写入都用 setTargetAtTime 做平滑，
   * 所以拖滑杆时不会「咔」地跳档。热更新：改音量/声像/暖度不用重建声部。
   */
  setMix(mix: Mix) {
    this.mix = mix;
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    this.master!.gain.setTargetAtTime(mix.master / 100, now, 0.05);
    this.musicGain!.gain.setTargetAtTime(mix.musicVolume / 100, now, 0.05);
    // 外部音乐跟着「音乐总音量」走，再乘它自己那档微调；两档相乘，用户看到的每一档都有用。
    this.lineGain?.gain.setTargetAtTime(mix.musicVolume / 100 * (mix.lineVolume ?? 100) / 100, now, 0.05);
    // 只有真正在响的声部算进叠加路数：被单独暂停的不该占一份补偿名额。
    // 一到三路不动（正常用法），超过三路才开始折，见 ambientScale 的注释。
    const live = [...this.voices.entries()].filter(([id]) => mix.tracks.find(t => t.id === id)?.enabled).length;
    this.ambientScale = live > 3 ? Math.sqrt(3 / live) : 1;
    for (const [id, voice] of this.voices) {
      const track = mix.tracks.find(t => t.id === id);
      if (!track) { this.forget(id); continue; }
      // 环境音的基础系数：0.45 时被音乐压得太狠，抬到 0.55 让它站得住。
      // 再按同时叠加的路数做一次功率补偿：几条不相关的声音叠在一起，响度按根号增长，
      // 统一除以 sqrt(路数) 能让「一路 200%」和「八路各 100%」听起来差不多，
      // 而不是路数一多就把总线和音乐一起顶进限幅器。
      // 最后乘上这一路素材自己的响度补偿：用户上传的素材本身就有 ±13 dB 的落差，
      // 滑杆应该调的是「相对比例」，不该拿来补素材的缺陷。
      voice.gain.gain.setTargetAtTime(track?.enabled ? track.volume / 100 * 0.55 * this.ambientScale * voice.loudness : 0, now, 0.15);
      if (track) {
        voice.pan.pan.setTargetAtTime(track.pan / 100, now, 0.08);
        voice.filter.frequency.setTargetAtTime(18000 * Math.pow(0.025, track.warmth / 100), now, 0.12);
        // 深度和封面可能在编辑面板里改过，热更新到声部上，下一拍就按新参数走
        voice.depth = track.duckDepth;
        voice.coverId = track.coverId;
      }
    }
  }
  /**
   * 取一张环境音的 AudioBuffer，双层缓存。
   *
   * buffers 存已解码的；loading 存「正在解」的 Promise——同一张被两路同时要时，
   * 后来者直接等前者的结果，不会重复解码一遍。这条在并发上限 3 下很重要。
   */
  private async getBuffer(track: Track): Promise<AudioBuffer> {
    const cached = this.buffers.get(track.id);
    if (cached) return cached;
    if (this.loading.has(track.id)) return this.loading.get(track.id)!;
    const pending = (async () => {
      const blob = await readAsset(track.id);
      if (!blob) throw new Error(`“${track.name}”的本地文件不可用，请移除后重新导入。`);
      const buffer = await this.ctx!.decodeAudioData(await blob.arrayBuffer());
      if (!this.destroyed) this.buffers.set(track.id, buffer); return buffer;
    })();
    this.loading.set(track.id, pending);
    try { return await pending; } finally { this.loading.delete(track.id); }
  }
  /**
   * 导入前的校验。两个限制都是给用户的**可理解**边界，不是技术限制：
   * 50 MB 挡住手滑选到整张专辑，10 分钟是「环境音是循环的，长的没意义」。
   * 顺带在这里把文件解码一遍——解不开就当场报错，不要等到播放时才发现。
   */
  async validateAmbient(file: File) {
    this.init();
    if (file.size > 50 * 1024 * 1024) throw new Error('单张环境音请控制在 50 MB 以内。');
    const buffer = await this.ctx!.decodeAudioData(await file.arrayBuffer()).catch(() => { throw new Error('无法读取这段音频，请使用 MP3、WAV、OGG 或 FLAC。'); });
    if (buffer.duration > 600) throw new Error('单段环境音最长 10 分钟，可循环播放。');
    return buffer;
  }
  cacheBuffer(id: string, buffer: AudioBuffer) { this.buffers.set(id, buffer); }
  /** 彻底忘记一张环境音：断掉声部的每一段连线、清缓存、从「正在响的名单」里摘掉。 */
  forget(id: string) {
    const voice = this.voices.get(id);
    if (voice) { voice.source.stop(); voice.source.disconnect(); voice.gain.disconnect(); voice.duck.disconnect(); voice.filter.disconnect(); voice.pan.disconnect(); voice.clip.disconnect(); this.voices.delete(id); }
    this.buffers.delete(id);
    // 删掉的那张不该还留在「正在响的名单」里，否则界面会继续转它的封套。
    if (this.status.ambientIds.includes(id)) {
      this.status.ambientIds = this.status.ambientIds.filter(key => key !== id);
      this.status.playing = this.voices.size > 0;
    }
  }
  /**
   * 试听一张唱片：播一段就停，用来「听一下这张到底是什么」。
   *
   * 从 10% 的位置起播而不是从头：很多音乐开头是几秒静音或淡入，
   * 从头放用户会以为没声音。时长固定，播完自己收。
   *
   * 试听期间环境音让到 30%：不然一片风声雨声压着，根本听不出这张唱片长什么样。
   * 用 gain 而不是 stopAmbience，是不想让环境音重新解码一遍。
   */
  async preview(blob: Blob, seconds = 8) {
    this.init();
    await this.ctx!.resume();
    this.stopPreview();
    const el = new Audio();
    el.preload = 'auto';
    const url = URL.createObjectURL(blob);
    el.src = url;
    const gain = this.ctx!.createGain();
    gain.gain.value = 0;
    const source = this.ctx!.createMediaElementSource(el);
    source.connect(gain).connect(this.master!);
    this.previewEl = el; this.previewSource = source; this.previewGain = gain; this.previewUrl = url;
    this.ambient!.gain.setTargetAtTime(0.3, this.ctx!.currentTime, 0.08);
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => finish(new Error('这段音频读得太慢，先别试听了。')), 8000);
        const done = () => finish();
        const fail = () => finish(new Error('无法播放这段音频。'));
        function finish(error?: Error) {
          clearTimeout(timeout);
          el.removeEventListener('loadedmetadata', done); el.removeEventListener('error', fail);
          if (error) reject(error); else resolve();
        }
        el.addEventListener('loadedmetadata', done, { once: true });
        el.addEventListener('error', fail, { once: true });
        el.load();
      });
      if (this.previewEl !== el) return;
      if (Number.isFinite(el.duration) && el.duration > 0) el.currentTime = el.duration * 0.1;
      gain.gain.setTargetAtTime(1, this.ctx!.currentTime, 0.06);
      await el.play().catch(() => undefined);
      if (this.previewEl !== el) return;
      this.previewTimer = setTimeout(() => this.stopPreview(), Math.max(1, seconds) * 1000);
    } catch (error) {
      if (this.previewEl === el) this.stopPreview();
      throw error;
    }
  }
  stopPreview() {
    clearTimeout(this.previewTimer); this.previewTimer = undefined;
    const el = this.previewEl, source = this.previewSource, gain = this.previewGain, url = this.previewUrl;
    const had = !!el;
    this.previewEl = undefined; this.previewSource = undefined; this.previewGain = undefined; this.previewUrl = undefined;
    if (gain && this.ctx) gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.03);
    if (this.ctx) this.ambient?.gain.setTargetAtTime(1, this.ctx.currentTime, 0.12);
    // 120ms 之后再掐断，让上面那条淡出真正走完，不然收尾会有一声脆响。
    //
    // 每个定时器都记进集合里，只为让 dispose() 能把还没跑的那些取消掉：
    // 那时 AudioContext 已经 close、source/gain 都断了，再去 pause、disconnect
    // 就是在碰已经死掉的对象。
    //
    // **不能**在这里取消上一个定时器。换段试听是「停旧的、开新的」，
    // 取消上一个就等于旧元素永远停在 paused 状态没人收尾——
    // 那正是「再点一次停止，不会留下第二份试听」这条测试守住的东西。
    // 每个定时器闭包里只有自己那一组 el/source/gain/url，互不干扰。
    if (el) {
      const cleanup = setTimeout(() => {
        this.cleanups.delete(cleanup);
        el.pause(); el.removeAttribute('src'); el.load(); source?.disconnect(); gain?.disconnect(); if (url) URL.revokeObjectURL(url);
      }, 120);
      this.cleanups.add(cleanup);
    }
    if (had) for (const listener of this.previewEnded) listener();
  }
  /**
   * 把一首歌装进指定的唱盘。
   *
   * autoplay 时不等元数据就按下播放：浏览器会在缓冲够的第一刻出声。
   * 原来的写法是「先等 loadedmetadata、再 play、再等缓冲」，三段等待串成一条链，
   * 用户点播放到听见声音之间就空出一段。现在元数据等待和播放并行。
   */
  private async arm(deck: Deck, blob: Blob, signal: AbortSignal, autoplay = false) {
    if (deck.url) URL.revokeObjectURL(deck.url);
    deck.url = URL.createObjectURL(blob);
    // preload 从 metadata 改成 auto：本地 blob 不消耗流量，让它一次性把数据备好
    deck.el.preload = 'auto';
    deck.el.src = deck.url;
    // load() 必须在 play() 之前。
    // 浏览器里 load() 会中止还没落地的播放请求（play() 的 promise 以 AbortError 被拒），
    // 而顺序播放接下一首走的正是「换 src → loadMusic」这条路：
    // 先 play 后 load 的话，第二首装上了、界面也切了，就是不出声。
    // 单曲循环不重新 arm、手动切歌走 swapMusic（play 在 arm 之后），所以只有顺序播放会中招。
    if (signal.aborted) return;
    deck.el.load();
    // play() 的 promise 才是「真正开始响」，元数据的 promise 只说明文件认得出来。
    // 失败（编解码不支持等）交给下面的 error 事件统一报，这里只吞掉自己的拒绝。
    // 但**要记住它到底响没响**：吞掉之后调用方无从判断，loadMusic 会照样置
    // musicPlaying = true，于是界面显示在放、其实一点声音没有。
    const playing = autoplay ? deck.el.play().catch(() => false) : Promise.resolve(true);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error('读取音乐超时，请换一个文件。')), 12000);
      const success = () => finish();
      const failure = () => finish(new Error('无法播放这个文件，请尝试 MP3、WAV、OGG 或 FLAC。'));
      const cancel = () => finish();
      const finish = (error?: Error) => {
        clearTimeout(timeout); deck.el.removeEventListener('loadedmetadata', success); deck.el.removeEventListener('error', failure);
        signal.removeEventListener('abort', cancel);
        if (error) reject(error); else resolve();
      };
      deck.el.addEventListener('loadedmetadata', success, { once: true });
      deck.el.addEventListener('error', failure, { once: true });
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
    return (await playing) !== false;
  }
  /**
   * 把一首歌装到当前唱盘上并开始播。
   *
   * 这里不再调用 pauseMusic()：它会把 status 置成「已暂停」再 emit，
   * 用户看到的是一小段「已暂停 → 播放中」的闪烁。冷启动时只需要把两块唱盘静音。
   */
  async loadMusic(blob: Blob) {
    this.init();
    this.cancelMusicWork(); this.clearTransition();
    for (const deck of this.decks) this.silence(deck);
    const { revision, signal } = this.beginMusicWork(), deck = this.decks[this.activeDeck];
    deck.owner = revision;
    const played = await this.arm(deck, blob, signal, true);
    if (!this.musicValid(revision)) return false;
    // arm 里已经按下播放，这里把这块唱盘的增益放回来（silence 刚把它清零）
    deck.gain.gain.cancelScheduledValues(this.ctx!.currentTime);
    deck.gain.gain.setValueAtTime(1, this.ctx!.currentTime); deck.level = 1;
    // 没真的响起来就如实说没播成，别让界面显示「播放中」骗人。
    // 文件本身是好的（arm 已确认元数据读出来了），多半是自动播放策略或设备被占用。
    if (!played) return false;
    this.status.musicPlaying = true;
    this.tick(); return true;
  }
  /**
   * 换歌：把新的一首装到空闲唱盘上先响起来，再按过渡方式推两块唱盘的音量。
   * crossfade 两块此消彼长；fade 先把旧的推到底再推新的；off 直接切。
   */
  async swapMusic(blob: Blob, mode: 'off' | 'crossfade' | 'fade', seconds: number) {
    this.init();
    const { revision, signal } = this.beginMusicWork();
    await this.ctx!.resume();
    if (!this.musicValid(revision)) return false;
    this.clearTransition();
    const from = this.decks[this.activeDeck];
    const to = this.spareDeck!;
    this.silence(to); to.owner = revision;
    await this.arm(to, blob, signal);
    if (!this.musicValid(revision)) return false;
    // 新唱盘先静音播放，从 0 开始推，避免出现半拍的爆音
    to.level = 0; to.gain.gain.cancelScheduledValues(this.ctx!.currentTime); to.gain.gain.setValueAtTime(0, this.ctx!.currentTime);
    // play() 被拒 ≠ 文件坏了。
    // 最常见的原因是浏览器自动播放策略（页面还没有用户手势），其次是设备被独占。
    // 原来这里是裸 await，拒绝会一路抛到 player.schedule() 的 catch，被当成
    // 「读不出这个文件」而把这张唱片记进 broken——文件明明是好的。
    // 这里只吞掉拒绝并按「没换成功」返回，坏文件仍然由 arm() 里的 error 事件判。
    try { await to.el.play(); } catch {
      if (to.owner === revision) this.silence(to);
      return false;
    }
    if (!this.musicValid(revision)) { if (to.owner === revision) this.silence(to); return false; }
    this.activeDeck = 1 - this.activeDeck;
    this.status.musicPlaying = true;
    const now = this.ctx!.currentTime;
    const span = mode === 'off' ? 0.02 : Math.max(0.1, seconds);
    const fromLevel = from.gain.gain.value;
    from.gain.gain.cancelScheduledValues(now);
    if (mode === 'crossfade') {
      to.gain.gain.setValueAtTime(0, now);
      to.gain.gain.linearRampToValueAtTime(1, now + span);
      from.gain.gain.setValueAtTime(fromLevel, now);
      from.gain.gain.linearRampToValueAtTime(0, now + span);
      to.level = 1; from.level = 0;
    } else if (mode === 'fade') {
      // 旧的先淡出到安静，新的在后半段再进来，中间留一个干净的呼吸
      const half = span / 2;
      from.gain.gain.setValueAtTime(fromLevel, now);
      from.gain.gain.linearRampToValueAtTime(0, now + half);
      to.gain.gain.setValueAtTime(0, now + half);
      to.gain.gain.linearRampToValueAtTime(1, now + span);
      to.level = 1; from.level = 0;
    } else {
      to.gain.gain.setValueAtTime(1, now);
      from.gain.gain.setValueAtTime(0, now);
      to.level = 1; from.level = 0;
    }
    // 等过渡走完再停掉旧唱盘，中途停会切断淡出
    this.transitionTimer = setTimeout(() => { if (this.decks[this.activeDeck] !== from) this.silence(from); this.transitionTimer = undefined; }, Math.round(span * 1000) + 40);
    this.tick(); return true;
  }
  /** 播放/暂停切换。没有 src 时抛错让上层提示——这里不静默吞掉，否则用户点了没反应。 */
  async toggleMusic() {
    this.init();
    if (!this.music?.src) throw new Error('先导入一首音乐，或试听内置旋律。');
    if (this.music.paused) await this.playMusic();
    else this.pauseMusic();
  }
  /**
   * 从暂停里恢复播放。
   *
   * 两处 await（resume、el.play）之间用户可能又暂停了，所以每步回来都要用 musicValid 复查；
   * 复查失败时如果这块唱盘已经归这次操作管，还得把增益收回静音，否则会留下一路幽灵音量。
   */
  async playMusic() {
    this.init();
    const { revision } = this.beginMusicWork();
    await this.ctx!.resume();
    if (!this.musicValid(revision)) return false;
    this.clearTransition(); this.silence(this.spareDeck!);
    // stopAll 会把唱盘推回静音，重新开播时把当前这块放回来
    const deck = this.decks[this.activeDeck];
    deck.owner = revision;
    deck.gain.gain.cancelScheduledValues(this.ctx!.currentTime);
    deck.gain.gain.setValueAtTime(1, this.ctx!.currentTime); deck.level = 1;
    await deck.el.play();
    if (!this.musicValid(revision)) { if (deck.owner === revision) this.silence(deck); return false; }
    this.status.musicPlaying = true; this.tick(); return true;
  }
  /** 暂停音乐。顺手取消过渡定时器：过渡正跑到一半时暂停，那个定时器会把旧唱盘再 sil 一次。 */
  pauseMusic() {
    this.cancelMusicWork(); this.clearTransition();
    for (const deck of this.decks) this.silence(deck);
    this.status.musicPlaying = false; this.tick(); this.emit();
  }
  /** 跳转。先夹到 [0, duration]：duration 在 metadata 到之前是 NaN，直接赋值会让播放器抛错。 */
  seek(seconds: number) { if (this.music && Number.isFinite(this.music.duration)) { this.music.currentTime = Math.max(0, Math.min(seconds, this.music.duration)); this.lastEmissionAt = -Infinity; this.tick(); } }
    /**
    * 彻底关掉。AudioContext 一旦 close 就再也不能用，所以这里要保证：
    * 所有定时器取消、所有 URL 释放、所有监听器清空。
    *
    * stopPreview 会排一个 120ms 的收尾定时器，它必须被显式取消——
    * 那个定时器闭包里握着 source/gain，而 ctx 马上要 close，再去碰就是碰死对象。
    */
  dispose() {
    this.destroyed = true;
    this.stopAll(); this.stopPreview(); clearInterval(this.timer);
    // stopPreview 会排一个 120ms 的收尾定时器，这里必须一并取消：
    // 走到 dispose 时 AudioContext 马上要 close，那个定时器再去碰 source/gain 就是空的。
    for (const cleanup of this.cleanups) clearTimeout(cleanup);
    this.cleanups.clear();
    for (const deck of this.decks) {
      deck.el.pause(); deck.el.removeAttribute('src'); deck.el.load();
      if (deck.url) URL.revokeObjectURL(deck.url);
    }
    void this.ctx?.close(); this.listeners.clear(); this.endedListeners.clear(); this.previewEnded.clear(); this.buffers.clear();
  }
}

/**
 * 内置试听旋律：手写生成一段 32 秒的 WAV，不占任何资源文件。
 *
 * 它的用途不只是「样例音乐」——第 8 个音之后插了 4 秒空档，
 * 就是为了让「自动避让」（音乐一响环境音就压下去）能被人的耳朵听出来。
 * 想改旋律请连那个空档一起考虑。
 */
export function makeDemoMusic(): Blob {
  const rate = 22050, duration = 32, length = rate * duration;
  const data = new Float32Array(length);
  const notes = [261.63, 329.63, 392, 493.88, 440, 392, 329.63, 293.66, 220, 261.63, 329.63, 392, 349.23, 329.63, 293.66, 261.63];
  notes.forEach((freq, n) => {
    // The middle quiet passage makes automatic ducking easy to hear.
    const start = n * 1.6 + (n >= 8 ? 4 : 0);
    for (let i = 0; i < rate * 2.8 && Math.floor(start * rate) + i < length; i++) {
      const t = i / rate;
      const envelope = Math.min(1, t / 0.035) * Math.exp(-t * 1.8);
      data[Math.floor(start * rate) + i] += envelope * (Math.sin(2 * Math.PI * freq * t) * 0.23 + Math.sin(4 * Math.PI * freq * t) * 0.055 + Math.sin(2 * Math.PI * freq * 0.5 * t) * 0.06);
    }
  });
  const bytes = new ArrayBuffer(44 + length * 2), view = new DataView(bytes);
  const text = (offset: number, str: string) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); text(8, 'WAVE'); text(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, data[i])) * 32767, true);
  return new Blob([bytes], { type: 'audio/wav' });
}
