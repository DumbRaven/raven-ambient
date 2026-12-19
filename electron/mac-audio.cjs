const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFile } = require('node:child_process');
const { createInterface } = require('node:readline');

// 每条消息都是完整的活跃输出清单。开发态或旧系统没有辅助程序时只依赖媒体会话。
function watchOutputs(onChange) {
  if (!process.resourcesPath) return null;
  const file = path.join(process.resourcesPath, 'audio-outputs');
  if (!fs.existsSync(file)) return null;
  let child;
  try {
    child = spawn(file, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { return null; }
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const apps = JSON.parse(line);
      if (Array.isArray(apps)) onChange(apps.filter(id => typeof id === 'string'));
    } catch { /* 下一条完整清单会恢复状态 */ }
  });
  child.once('error', () => lines.close());
  child.once('close', () => onChange([]));
  return () => {
    lines.close();
    child.kill();
  };
}

const volumeTargets = new Map([
  ['com.apple.music', 'com.apple.Music'],
  ['com.spotify.client', 'com.spotify.client'],
]);

// 两款播放器都公开 sound volume。第一次访问会要求「自动化」授权，只能由用户手势触发。
function appVolume(bundle, value, signal) {
  const target = volumeTargets.get(bundle.toLowerCase());
  if (!target || (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 100))) return null;
  const application = 'application id "' + target + '"';
  const script = [
    'if ' + application + ' is not running then return -1',
    'tell ' + application,
    ...(value === undefined ? [] : ['set sound volume to ' + value]),
    'return sound volume',
    'end tell',
  ];
  return new Promise(resolve => {
    const args = script.flatMap(line => ['-e', line]);
    execFile('/usr/bin/osascript', args, { timeout: 15000, signal }, (error, stdout) => {
      const result = Number(stdout);
      resolve(!error && stdout.trim() && Number.isFinite(result) && result >= 0 && result <= 100 ? Math.round(result) : null);
    });
  });
}

module.exports = { watchOutputs, appVolume };
