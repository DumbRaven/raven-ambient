import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { tapPlatform } from './audio-tap-bridge';
import { appLabel } from './now-playing';
import { playerVolume } from './system-audio-bridge';

/** 按 app 重新挂载，防止把上一首的滑杆值写给另一个播放器。 */
export default function PlayerVolume({ app, receiving }: { app: string; receiving?: boolean }) {
  const mac = tapPlatform() === 'darwin';
  const supported = !mac || ['com.apple.music', 'com.spotify.client'].includes(app.toLowerCase());
  const [volume, setVolume] = useState<number | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef(false);
  const revision = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const queued = useRef<number | undefined>(undefined);
  const previousLive = useRef(receiving);
  const label = appLabel(app) + ' 音量';

  const request = useCallback(async (value?: number) => {
    const id = ++revision.current;
    if (value === undefined) setPending(true);
    else setVolume(value);
    const actual = await playerVolume(app, value);
    if (!active.current || id !== revision.current) return;
    setPending(false);
    setFailed(actual === null);
    setVolume(actual);
  }, [app]);

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const value = queued.current;
    queued.current = undefined;
    if (value !== undefined) void request(value);
  }, [request]);

  function change(value: number) {
    // 拖动时本地连续反馈。让系统合并中间值，松手或键盘停顿时提交最终值。
    revision.current++;
    setVolume(value);
    queued.current = value;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 100);
  }

  useEffect(() => {
    active.current = true;
    // macOS 的读取也可能触发自动化授权，只在明确点选后请求。
    if (!mac) void request();
    return () => {
      active.current = false;
      revision.current++;
      window.clearTimeout(timer.current);
    };
  }, [mac, request]);

  useEffect(() => {
    // Windows 的进程可能先于它的混音器会话出现，收到首帧后再读一次。
    if (!mac && receiving && !previousLive.current && queued.current === undefined) void request();
    previousLive.current = receiving;
  }, [receiving, mac, request]);

  if (!supported) return <small className="line-volume-note">请在 {appLabel(app)} 中调节音量</small>;
  if (volume === null) return (
    <button type="button" disabled={pending} className="text-button line-volume-connect" onClick={() => void request()}>
      {pending ? '正在读取音量…' : failed ? '暂时无法调节音量 · 重试' : '调节 ' + label}
    </button>
  );
  return (
    <label className="line-volume">
      <span>{label}</span>
      <input type="range" min={0} max={100} value={volume} aria-label={label}
        onChange={event => change(Number(event.target.value))}
        onPointerUp={flush} onKeyUp={flush} onBlur={flush}
        style={{ '--fill': volume + '%' } as CSSProperties} />
      <small>{volume}%</small>
    </label>
  );
}
