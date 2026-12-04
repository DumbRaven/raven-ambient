import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appLabel, emptyNowPlaying, hasTrack, parseNowPlaying, playbackHint, trackSubtitle,
  type NowPlaying,
} from '../src/now-playing.ts';

const track = (patch: Partial<NowPlaying> = {}): NowPlaying => ({ ...emptyNowPlaying, ...patch });

test('认得的播放器给中文名，认不出的原样显示文件名', () => {
  assert.equal(appLabel('cloudmusic.exe'), '网易云音乐');
  assert.equal(appLabel('QQMusic.exe'), 'QQ 音乐');
  assert.equal(appLabel('Spotify.exe'), 'Spotify');
  assert.equal(appLabel('SomeNewPlayer.exe'), 'SomeNewPlayer');
  assert.equal(appLabel(''), '');
});

test('可执行名带前缀也能认出来（Chromium 打包的播放器常见）', () => {
  assert.equal(appLabel('NetEase.CloudMusic.exe'), '网易云音乐');
});

test('macOS 给的是 bundle id，先归一成可执行名再查表', () => {
  // 桥只能放在 appLabel 里：appNames 的 key 是可执行名，混进 bundle id 之后
  // 「显示名」和「平台标识」就成了同一张表，下一个人不知道该往哪边加。
  assert.equal(appLabel('com.apple.Music'), 'Apple Music');
  assert.equal(appLabel('com.netease.163music'), '网易云音乐');
  assert.equal(appLabel('com.tencent.QQMusicMac'), 'QQ 音乐');
  // 陌生 bundle id 原样返回，不编造名字。
  assert.equal(appLabel('com.example.SomePlayer'), 'com.example.SomePlayer');
  // 桥是按整串匹配的，不是子串：
  assert.equal(appLabel('com.netease.163music.helper'), 'com.netease.163music.helper');
});

test('没有标题就算没在放，空白字符串也不算', () => {
  assert.equal(hasTrack(track()), false);
  assert.equal(hasTrack(track({ title: '   ' })), false);
  assert.equal(hasTrack(track({ title: 'Final Touch' })), true);
});

test('副标题按「歌手 · 播放器」拼，缺一半就不留空当', () => {
  assert.equal(trackSubtitle(track({ title: 'A', artist: 'Ef', app: 'cloudmusic.exe' })), 'Ef · 网易云音乐');
  assert.equal(trackSubtitle(track({ title: 'A', artist: 'Ef' })), 'Ef');
  assert.equal(trackSubtitle(track({ title: 'A', app: 'cloudmusic.exe' })), '网易云音乐');
  assert.equal(trackSubtitle(track({ title: 'A', artist: ' ', app: 'cloudmusic.exe' })), '网易云音乐');
});

test('只在暂停或停止时给提示，正在放的时候不打扰', () => {
  assert.equal(playbackHint(track({ title: 'A', status: 'Playing' })), '');
  assert.equal(playbackHint(track({ title: 'A', status: 'Paused' })), '已暂停');
  assert.equal(playbackHint(track({ title: 'A', status: 'Stopped' })), '已停止');
  assert.equal(playbackHint(track()), '');
});

test('解析原始 JSON：字段缺失不炸，playing 以 status 为准', () => {
  const parsed = parseNowPlaying({
    app: 'cloudmusic.exe', title: 'Final Touch', artist: 'Ef',
    status: 'Playing', playing: false, cover: 'data:image/jpeg;base64,AAAA',
  });
  assert.equal(parsed.title, 'Final Touch');
  assert.equal(parsed.playing, true, 'playing 应该跟着 status 走，别被上游的布尔值带偏');
  assert.equal(parsed.cover, 'data:image/jpeg;base64,AAAA');

  const bare = parseNowPlaying({ title: '只有标题' });
  assert.equal(bare.title, '只有标题');
  assert.equal(bare.status, 'None');
  assert.equal(bare.playing, false);
  assert.equal(bare.cover, '');
});

test('同时开两个播放器时，把「还有谁在放」也带出来', () => {
  const parsed = parseNowPlaying({
    app: 'Chrome', title: 'play.html', status: 'Playing',
    // 上游给的是 AUMID（PotPlayer 那个是 exe 名），到这儿必须都换成显示名
    others: ['PotPlayerMini64.exe', 'Spotify.exe'],
  });
  assert.deepEqual(parsed.others, ['PotPlayer', 'Spotify']);

  // 自己不算「另外还有一个」——上游偶有把自己也塞进列表的情况
  assert.deepEqual(parseNowPlaying({ app: 'Chrome', others: ['Chrome'] }).others, []);
  // 重复、非字符串、空串都丢掉
  assert.deepEqual(
    parseNowPlaying({ app: 'Chrome', others: ['Spotify.exe', 'spotify.exe', 42, '', 'Spotify'] }).others,
    ['Spotify'],
  );
  // 同时开一堆播放器也最多列三个，多了反而看不清
  assert.deepEqual(
    parseNowPlaying({ app: 'Chrome', others: ['a.exe', 'b.exe', 'c.exe', 'd.exe', 'e.exe'] }).others,
    ['a', 'b', 'c'],
  );
  assert.deepEqual(parseNowPlaying({ app: 'Chrome' }).others, []);
});

test('非对象输入一律当成空快照，不抛错', () => {
  assert.deepEqual(parseNowPlaying(null), emptyNowPlaying);
  assert.deepEqual(parseNowPlaying(undefined), emptyNowPlaying);
  assert.deepEqual(parseNowPlaying('字符串'), emptyNowPlaying);
  assert.deepEqual(parseNowPlaying(42), emptyNowPlaying);
});

test('只接受 data:image 封面，别的东西不能塞进 img 的 src', () => {
  assert.equal(parseNowPlaying({ cover: 'https://example.com/x.jpg' }).cover, '');
  assert.equal(parseNowPlaying({ cover: 'javascript:alert(1)' }).cover, '');
  assert.equal(parseNowPlaying({ cover: 'data:text/html;base64,AAAA' }).cover, '');
  assert.equal(parseNowPlaying({ cover: 'data:image/png;base64,BBBB' }).cover, 'data:image/png;base64,BBBB');
});
