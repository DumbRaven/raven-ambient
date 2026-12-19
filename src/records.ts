import { clamp, type Mix } from './model.ts';
import { findAmbientCover, matchAmbientCover } from './ambient-covers.ts';
import { depthRange, percentToDb } from './ducking.ts';

export type RecordType = 'music' | 'ambient';
export type RecordItem = {
  id: string; assetId: string; name: string; artist: string; description: string;
  category: RecordType; duration: number; format: string; size: number;
  color: string; coverId?: string; coverPreset?: string; fingerprint: string; volume: number; pan: number; warmth: number;
  /** 音乐响起时压低的量，分贝。0 表示这张不避让。 */
  duckDepth: number;
};
/**
 * 媒体库里的东西：图片和视频。
 * 和唱片不同，它们不进 IndexedDB，库里只记路径——一个 1080p 的视频几百 MB，
 * 存进 IndexedDB 每次播放都得先整个读出来才能播。
 */
export type MediaKind = 'image' | 'video';
export const mediaKinds: MediaKind[] = ['image', 'video'];
/** 文件还在不在，由页面侧判断（主进程只在扫描时才知道）。 */
export function isMediaKind(value: unknown): value is MediaKind {
  return typeof value === 'string' && (mediaKinds as string[]).includes(value);
}
export type MediaItem = {
  /** 绝对路径。同一个文件反复扫描不会变成两条。 */
  id: string;
  kind: MediaKind;
  path: string;
  name: string;
  size: number;
  /**
   * 主进程扫描时一次 statSync 顺手拿到的修改时间（毫秒时间戳）。
   * 票面上的 DATE / TIME 直接印它——这是票上唯一能和文件对上的时间。
   * 老版本存下来的库没有这个字段；扫描器读不到时间时也不塞 0。
   */
  mtime?: number;
  /** 来自壁纸库的条目记作品目录，普通文件为空。用来区分来源与去重。 */
  source?: string;
  /** 不能直接播时的说明（比如场景壁纸只显示预览图）。 */
  note?: string;
};
/** 音乐的播放顺序：列表循环、单曲循环、随机播放。 */
export type PlayOrder = 'sequence' | 'repeat-one' | 'shuffle';
export const playOrders: PlayOrder[] = ['sequence', 'repeat-one', 'shuffle'];
export const orderNames: Record<PlayOrder, string> = { sequence: '列表循环', 'repeat-one': '单曲循环', shuffle: '随机播放' };
/** 播放顺序按固定顺序循环切换：列表 → 单曲 → 随机 → 列表。 */
export function nextOrder(order: PlayOrder): PlayOrder {
  return playOrders[(playOrders.indexOf(order) + 1) % playOrders.length];
}
/** 手动切歌时两首音乐之间的过渡方式。 */
export type TrackTransition = 'off' | 'crossfade' | 'fade';
export const trackTransitions: TrackTransition[] = ['off', 'crossfade', 'fade'];
export const transitionNames: Record<TrackTransition, string> = { off: '直接切换', crossfade: '交叉淡化', fade: '淡出后淡入' };
export const transitionHints: Record<TrackTransition, string> = {
  off: '上一首立刻停，下一首立刻响。',
  crossfade: '上一首还没淡完，下一首已经进来，中间不断声。',
  fade: '上一首先退到安静，下一首再慢慢进来。',
};
/** 过渡时长（秒），与唱片切换动画等长，换碟和换声是同一次呼吸。 */
export const transitionDuration = 1;
export type Cabinet = {
  version: 2; records: RecordItem[]; queue: string[]; ambience: string[];
  master: number; musicVolume: number; ducking: boolean;
  order: PlayOrder;
  transition: TrackTransition;
  /** 外部音乐模式：音乐交给别的播放器，本程序只留环境音。 */
  lineMode: boolean;
  /** 兼容输入的回放微调（0–100）。原生应用音量由各自播放器管理。 */
  lineVolume: number;
  /** 被单独按了暂停的环境音（记录 id）。不在这里面的照常流动。 */
  muted: string[];
  theme: string; imageName: string;
  /** 媒体库里的图片和视频，只存路径。 */
  media: MediaItem[];
  /** 用户加进来的媒体目录。下次启动靠它重新扫，不把绝对路径当配置写死。 */
  mediaDirs: string[];
};
export const emptyCabinet: Cabinet = { version: 2, records: [], queue: [], ambience: [], master: 60, musicVolume: 70, ducking: true, order: 'sequence', transition: 'crossfade', lineMode: false, lineVolume: 100, muted: [], theme: '#9a8b78', imageName: '', media: [], mediaDirs: [] };
export const recordColors = ['#879a91', '#aaa2b4', '#bd9b80', '#8c9caa', '#aaa481', '#b28e92'];

/** 默认避让 9 dB，约等于旧版 65% 的手感。 */
export const defaultDuckDepth = 9;

/**
 * 把旧的百分比换算成分贝，只用于读旧数据。
 * 旧版说「降低 65%」，意思是振幅乘 0.35，也就是 −9.1 dB。
 */
export function percentToDepth(percent: number): number {
  return percentToDb(percent);
}

/**
 * 把存档里的柜子修成可用的。这是整个应用最脏的一段，因为要同时兼容三个年代的数据。
 *
 * 丢掉的：没有 id/assetId/name、category 不认识、id 重复的唱片（重复会让 React key 撞车）。
 * 兼容的：旧数据只有 duckAmount 百分比，没有 duckDepth dB —— percentToDepth 换一次。
 * 只留「还在库里、还是环境音」的静音 id：原来只校验类型，删掉一张唱片后它的 id 会永远
 * 留在 muted 里并占着 slice(0,8) 的名额，用户明明只静音了 3 条却存不进新的。
 */
export function sanitizeCabinet(value: unknown): Cabinet {
  if (!value || typeof value !== 'object') return structuredClone(emptyCabinet);
  const v = value as Partial<Cabinet> & { duckAmount?: number; duckDepth?: number };
  const seen = new Set<string>();
  // 旧数据里没有 duckDepth，只有 duckAmount 百分比，读的时候一起兼容
  const incoming = (Array.isArray(v.records) ? v.records : []) as (RecordItem & { duckAmount?: number })[];
  const records = incoming.filter(r => {
    if (!r || typeof r.id !== 'string' || !r.id || seen.has(r.id) || typeof r.assetId !== 'string' || !r.assetId || typeof r.name !== 'string' || !['music', 'ambient'].includes(r.category)) return false;
    seen.add(r.id); return true;
  }).map(r => ({
    ...r, name: r.name.slice(0, 100), artist: typeof r.artist === 'string' ? r.artist.slice(0, 100) : '本地收藏',
    description: typeof r.description === 'string' ? r.description.slice(0, 500) : '',
    duration: clamp(r.duration, 0, 86400), size: clamp(r.size, 0, 1e10), format: typeof r.format === 'string' ? r.format.slice(0, 12) : 'AUDIO',
    fingerprint: typeof r.fingerprint === 'string' ? r.fingerprint : r.id,
    color: /^#[0-9a-f]{6}$/i.test(r.color) ? r.color : recordColors[0],
    coverId: typeof r.coverId === 'string' ? r.coverId : undefined,
    coverPreset: r.category === 'ambient' ? (findAmbientCover(r.coverPreset)?.id ?? (!r.coverId ? matchAmbientCover(r.name)?.id : undefined)) : undefined,
    // 导入时已经做过响度归一化（见 loudness.ts），素材之间不再差十几个 dB，
    // 所以 100% 就够用了，不需要再把上限放到 200。
    volume: clamp(r.volume ?? 60, 0, 100),
    pan: clamp(r.pan ?? 0, -100, 100), warmth: clamp(r.warmth ?? 0),
    // 新字段优先；旧数据里只有百分比，换算一次即可，用户不会感觉到断层
    duckDepth: clamp(
      typeof r.duckDepth === 'number' ? r.duckDepth : percentToDepth(r.duckAmount ?? v.duckAmount ?? 65),
      depthRange.min, depthRange.max,
    ),
  }));
    /**
    * 把一组 id 洗干净：去重、只留字符串、只留「还在库里且类别对得上」的。
    *
    * 这一步是必需的：删唱片时不会回头清 queue/ambience，所以存档里的 id 可能指向
    * 已经不存在的东西。脏 id 传进播放器会让它以为队列里有歌，实际一张都放不出来。
    */
  const ids = (list: unknown, type: RecordType) => [...new Set(Array.isArray(list) ? list : [])].filter((id): id is string => typeof id === 'string' && records.some(r => r.id === id && r.category === type));
  return { version: 2, records, queue: ids(v.queue, 'music'), ambience: ids(v.ambience, 'ambient').slice(0, 8),
    master: clamp(v.master ?? 60), musicVolume: clamp(v.musicVolume ?? 70), ducking: v.ducking !== false,
    order: playOrders.includes(v.order as PlayOrder) ? (v.order as PlayOrder) : 'sequence',
    transition: trackTransitions.includes(v.transition as TrackTransition) ? (v.transition as TrackTransition) : emptyCabinet.transition,
    lineMode: v.lineMode === true,
    lineVolume: clamp(v.lineVolume ?? 100),
    // 只留「还在库里、还是环境音」的 id。
    //
    // 原来只校验类型，于是删掉一张唱片后它的 id 会永远留在 muted 里，
    // 而且 slice(0, 8) 会把它当成占位——用户明明只静音了 3 条，却因为
    // 4 个已删除的 id 占着名额，后面的静音根本存不进去。
    // 这也让「重开软件后某条环境音自己静音了」变得可能：
    // 备份里那条 id 一旦被别的唱片复用，它一进来就是静音的。
    muted: Array.isArray(v.muted)
      ? [...new Set(v.muted)]
        .filter((id): id is string => typeof id === 'string' && records.some(r => r.id === id))
        .slice(0, 8)
      : [],
    theme: /^#[0-9a-f]{6}$/i.test(v.theme ?? '') ? v.theme! : emptyCabinet.theme,
    imageName: typeof v.imageName === 'string' ? v.imageName : '',
    // 媒体只做最轻的校验：路径得像路径、类型得认识，剩下的交给主进程的白名单。
    // 这里不能把不认识的丢掉就报错——旧版本存下来的库里根本没有这两个字段。
    media: (Array.isArray(v.media) ? v.media : [])
      .filter((m): m is MediaItem => !!m && typeof m === 'object'
        && typeof (m as MediaItem).id === 'string' && (m as MediaItem).id.length > 0
        && typeof (m as MediaItem).path === 'string' && (m as MediaItem).path.length > 0
        && isMediaKind((m as MediaItem).kind)
        // 旧版本存过场景壁纸的预览图（带 note）。放映只放图片和视频，这类条目不再保留。
        && !(m as MediaItem).note)
      .map(m => ({
        id: m.id, kind: m.kind, path: m.path,
        name: typeof m.name === 'string' ? m.name.slice(0, 200) : '',
        size: clamp(m.size, 0, 1e12),
        // 缺失就是缺失，不要补 0（0 会被印成 1970 年）。上限 4e15 ≈ 2096 年，
        // 只是挡住明显坏掉的值，不是真在防未来。
        mtime: typeof m.mtime === 'number' && Number.isFinite(m.mtime) ? clamp(m.mtime, 0, 4e15) : undefined,
        source: typeof m.source === 'string' ? m.source.slice(0, 500) : undefined,
        note: typeof m.note === 'string' ? m.note.slice(0, 200) : undefined,
      })),
    mediaDirs: (Array.isArray(v.mediaDirs) ? v.mediaDirs : [])
      .filter((d): d is string => typeof d === 'string' && d.length > 0)
      .slice(0, 20) };
}
  /**
  * 选中/取消一张唱片。音乐进 queue，环境音进 ambience。
  *
  * 环境音超过 8 张时**抛错**而不是静默拒绝：用户点了却什么都不发生，比报错更难懂。
  */
export function toggleRecord(cabinet: Cabinet, id: string): Cabinet {
  const record = cabinet.records.find(r => r.id === id);
  if (!record) return cabinet;
  const key = record.category === 'music' ? 'queue' : 'ambience';
  const list = cabinet[key];
  if (key === 'ambience' && !list.includes(id) && list.length >= 8) throw new Error('最多同时叠加 8 张环境音唱片。');
  return { ...cabinet, [key]: list.includes(id) ? list.filter(item => item !== id) : [...list, id] };
}
  /** 从库里删掉一张，同时把队列、环境音里的引用一起清掉——只删 records 会留下指向空气的 id。 */
export function removeRecord(cabinet: Cabinet, id: string): Cabinet {
  return { ...cabinet, records: cabinet.records.filter(r => r.id !== id), queue: cabinet.queue.filter(item => item !== id), ambience: cabinet.ambience.filter(item => item !== id) };
}
  /** 顺序播放的下一个，到队尾回到开头。current 不在队列里时从头开始。 */
export function nextInQueue(queue: string[], current?: string): string | undefined {
  if (!queue.length) return undefined;
  const index = current ? queue.indexOf(current) : -1;
  return queue[(index + 1) % queue.length];
}
/**
 * 按当前播放顺序取下一首。
 * manual 表示用户主动点「下一首」——单曲循环下手动切歌仍然换一首，只有自然放完才重播。
 */
export function nextInOrder(queue: string[], current: string | undefined, order: PlayOrder, random: () => number = Math.random, manual = false): string | undefined {
  if (!queue.length) return undefined;
  if (order === 'repeat-one' && !manual) return current && queue.includes(current) ? current : queue[0];
  if (order === 'shuffle') return shufflePick(queue, current, random);
  return nextInQueue(queue, current);
}
  /**
  * 上一个。随机模式下也是「抽一首别的」而不是回到上一首——
  * 因为随机模式本来就没有「上一条」的概念，用户按倒退期待的是「换一首」。
  */
export function previousInOrder(queue: string[], current: string | undefined, order: PlayOrder, random: () => number = Math.random): string | undefined {
  if (!queue.length) return undefined;
  if (order === 'shuffle') return shufflePick(queue, current, random);
  const index = Math.max(0, current ? queue.indexOf(current) : 0);
  return queue[(index - 1 + queue.length) % queue.length];
}
/** 把列表里的一项挪到新位置，返回新数组；位置越界时原样返回。 */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= list.length || to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
/** 随机挑一首，尽量不重复当前这首；只有一首时就是它自己。 */
function shufflePick(queue: string[], current: string | undefined, random: () => number): string {
  if (queue.length === 1) return queue[0];
  const pool = current ? queue.filter(id => id !== current) : queue;
  const at = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)));
  return pool[at] ?? queue[0];
}
  /**
  * 柜子 → 混音参数。注意 `tracks[].id` 用的是 **assetId 而不是 record.id**：
  * 引擎要的是存储层的键（去 IndexedDB 取文件），不是界面上的唱片号。
  *
  * `ducking: true` 写死是有意的：避让不是可选项，是这间屋子的基本行为，见交接文档「明确不改」。
  */
export function cabinetMix(cabinet: Cabinet): Mix {
  return {
    master: cabinet.master, musicVolume: cabinet.musicVolume, ducking: true,
    // 旧存档的 lineVolume 只交给接入 Web Audio 的兼容输入。
    lineVolume: cabinet.lineVolume,
    tracks: cabinet.records.filter(r => r.category === 'ambient' && cabinet.ambience.includes(r.id)).map(r => ({
      id: r.assetId, name: r.name, detail: r.description, kind: 'file', volume: r.volume, pan: r.pan, warmth: r.warmth,
      duckDepth: r.duckDepth, coverId: r.coverPreset, enabled: !cabinet.muted.includes(r.id),
    })),
  };
}
export type CabinetFilter = 'selected' | RecordType;
  /**
  * 柜子里要显示哪些。三种过滤（选中 / 音乐 / 环境音）+ 搜索词。
  *
  * 外部音乐模式下的过滤是**只影响显示**的：queue 原样保存，切回正常模式时
  * 用户之前选好的音乐都还在。这一点别改成「顺手清掉」——那等于每次切模式都清空选择。
  */
export function cabinetRecords(cabinet: Cabinet, filter: CabinetFilter, query = ''): RecordItem[] {
  // 外部音乐模式下音乐交给别的播放器，唱片柜里只剩环境音。
  // 这里只做显示层过滤，queue 原样保存，切回正常模式时音乐选择还在。
  const records = filter === 'selected'
    ? [...cabinet.queue, ...cabinet.ambience].map(id => cabinet.records.find(r => r.id === id)).filter((r): r is RecordItem => !!r)
    : cabinet.records.filter(r => r.category === filter);
  return records
    .filter(r => !cabinet.lineMode || r.category === 'ambient')
    .filter(r => `${r.name} ${r.artist}`.toLowerCase().includes(query.trim().toLowerCase()));
}
export function isAudioFile(file: { name: string; type: string }) { return file.type.startsWith('audio/') || /\.(mp3|wav|ogg|flac|m4a|aac|opus|aiff|aif|webm)$/i.test(file.name); }
export const fingerprint = (file: File) => `${file.name}:${file.size}:${file.lastModified}`;

/** 唱片柜每页最多摆 6 张（2 列 × 3 行），超出部分翻页。 */
export const PAGE_SIZE = 6;

/**
 * 把唱片架页码收敛到有效范围，空列表也返回 0，避免删除唱片后停在空白页。
 *
 * 别和 `ticket.ts` 的 `clampTicketPage` 混：同名的那份是票根分页，
 * `+Infinity` 在那边顶到最后一页，在这里一律归零。
 */
export function clampPage(page: number, total: number, size = PAGE_SIZE): number {
  const pages = Math.max(1, Math.ceil(total / size));
  if (!Number.isFinite(page)) return 0;
  return Math.min(pages - 1, Math.max(0, Math.trunc(page)));
}

  /** 一共几页。至少一页：空库也要显示第一页，否则下面的翻页按钮会没有落点。 */
export function pageCount(total: number, size = PAGE_SIZE): number {
  return Math.max(1, Math.ceil(total / size));
}

  /** 切出一页。页码越界时夹回有效范围而不是抛错——存档里可能留着旧页码。 */
export function paginate<T>(items: T[], page: number, size = PAGE_SIZE): T[] {
  const at = clampPage(page, items.length, size);
  return items.slice(at * size, at * size + size);
}
