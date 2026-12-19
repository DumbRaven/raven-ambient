// Mac 版包含识别工具和音频辅助程序。只在打包机上需要 Xcode Command Line Tools。
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const stageRoot = path.join(root, '.qa');
fs.mkdirSync(stageRoot, { recursive: true });

const ARCH = 'arm64';
const outDir = path.join(root, 'release', `mac-${ARCH}`);

/**
 * ditto 打出的 zip 写中文文件名时不设 UTF-8 通用标志位（0x800）。
 * macOS 解压没事，但 Windows 的 zip 查看器会读成乱码（`使用说明.html`）。
 * 这里直接给中央目录和本地文件头补上这个标志位。
 */
function markUtf8NameFlags(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('找不到 ZIP 目录结尾');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  let changed = 0;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 中央目录损坏');
    const n = buf.readUInt16LE(p + 28), e = buf.readUInt16LE(p + 30), c = buf.readUInt16LE(p + 32);
    const name = buf.subarray(p + 46, p + 46 + n).toString('utf8');
    if (/[^\x00-\x7f]/.test(name) && !name.includes('\ufffd')) {
      buf.writeUInt16LE(buf.readUInt16LE(p + 8) | 0x800, p + 8);
      const off = buf.readUInt32LE(p + 42);
      if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error('ZIP 本地文件头损坏');
      buf.writeUInt16LE(buf.readUInt16LE(off + 6) | 0x800, off + 6);
      changed++;
    }
    p += 46 + n + e + c;
  }
  if (changed) fs.writeFileSync(zipPath, buf);
  return changed;
}

const vendor = path.join(root, 'build/vendor/media-control');
const bottle = path.join(vendor, 'media-control-0.9.1.arm64_sequoia.bottle.tar.gz');
const digest = createHash('sha256').update(fs.readFileSync(bottle)).digest('hex');
if (digest !== '6d4157ae2d89e89e2e911a215b672b46d17e28ff38ee443f86c1def353af8e52') {
  throw new Error('media-control 0.9.1 与 Homebrew 公布的 arm64_sequoia 校验值不符');
}
const input = fs.mkdtempSync(path.join(stageRoot, 'package-mac-'));
const tools = path.join(input, 'mac-tools');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const electronVersion = JSON.parse(
  fs.readFileSync(path.join(root, 'node_modules/electron/package.json'), 'utf8'),
).version;

function stageTools() {
  // media-control 按脚本的实际路径找相邻 lib、Frameworks。保留 Framework 内部相对链接。
  const output = path.join(tools, 'media-control');
  fs.mkdirSync(output, { recursive: true });
  execFileSync('/usr/bin/tar', ['-xzf', bottle, '-C', output, '--strip-components=2',
    'media-control/0.9.1/bin', 'media-control/0.9.1/lib', 'media-control/0.9.1/Frameworks'], { stdio: 'inherit' });
  fs.copyFileSync(path.join(vendor, 'LICENSE'), path.join(output, 'LICENSE'));
  execFileSync('/usr/bin/xcrun', ['clang', '-fobjc-arc', '-arch', ARCH, '-mmacosx-version-min=13.0',
    '-framework', 'CoreAudio', '-framework', 'Foundation', path.join(root, 'scripts/mac-audio-outputs.m'),
    '-o', path.join(tools, 'audio-outputs')], { stdio: 'inherit' });
}

function checkApp(app) {
  const resources = path.join(app, 'Contents/Resources');
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  fs.accessSync(path.join(app, 'Contents/MacOS/Raven Ambient'), fs.constants.X_OK);
  fs.accessSync(path.join(resources, 'app.asar.unpacked/electron/vendor/audiotee'), fs.constants.X_OK);
  const installed = path.join(resources, 'media-control');
  for (const file of ['bin/media-control', 'lib/media-control/mediaremote-adapter.pl',
    'lib/media-control/MediaRemoteAdapterTestClient', 'Frameworks/MediaRemoteAdapter.framework/MediaRemoteAdapter']) {
    fs.accessSync(path.join(installed, file), fs.constants.X_OK);
  }
  fs.accessSync(path.join(installed, 'LICENSE'));
  for (const file of ['app.asar', 'sck/node_modules/node-gyp-build/index.js', 'sck/node_modules/ws/index.js',
    'sck/node_modules/screencapturekit-audio-capture/prebuilds/darwin-arm64/screencapturekit-audio-capture.node']) {
    fs.accessSync(path.join(resources, file));
  }
  const tool = path.join(installed, 'bin/media-control');
  const version = execFileSync(tool, ['version'], { encoding: 'utf8', timeout: 5000 });
  if (!version.startsWith('media-control 0.9.1')) throw new Error('内置 media-control 版本不符');
  // 仅加载组件，构建机上可以没有登录的桌面会话，无需请求录音或自动化权限。
  if (Number(require('node:os').release().split('.')[0]) >= 24) {
    execFileSync('/usr/bin/perl', ['-MDynaLoader', '-e', 'DynaLoader::dl_load_file($ARGV[0], 0) or die DynaLoader::dl_error()',
      path.join(installed, 'Frameworks/MediaRemoteAdapter.framework/MediaRemoteAdapter')], { timeout: 5000 });
  }
  const outputs = execFileSync(path.join(resources, 'audio-outputs'), [], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 5000 });
  if (!Array.isArray(JSON.parse(outputs.toString()))) throw new Error('音频输出查询不可用');
}

function packageApp() {
  stageTools();
  for (const folder of ['dist', 'electron']) {
    fs.cpSync(path.join(root, folder), path.join(input, folder), { recursive: true, errorOnExist: true });
  }
  // 从 Windows 导出的源码可能缺少可执行位。在签名前修复副本，运行时无需写入 .app。
  fs.chmodSync(path.join(input, 'electron/vendor/audiotee'), 0o755);
  fs.mkdirSync(path.join(input, 'build'));
  fs.copyFileSync(path.join(root, 'build/raven-logo.png'), path.join(input, 'build/raven-logo.png'));

  const { name, version, description, author, main, type } = pkg;
  const build = {
    ...pkg.build,
    npmRebuild: false,
    electronVersion,
    electronDist: path.join(root, 'node_modules/electron/dist'),
    directories: { output: path.join(root, 'release') },
    extraResources: [
      { from: tools, to: '.' },
      { from: path.join(root, 'build/raven-logo.png'), to: 'raven-logo.png' },
      /**
       * ScreenCaptureKit 那个原生模块**不进 asar**：electron-builder 只把生产依赖里
       * 实际被引用的收进去，而这个包是 optionalDependencies、Windows 上根本不装，
       * 走依赖树发现不到；何况 .node 放在 asar 里也加载不了（Electron 只当它是压缩数据）。
       *
       * 所以整棵拷到 Resources/sck/node_modules/，由 electron/system-audio-sck.cjs
       * 按 process.resourcesPath 拼绝对路径 require。三个包缺一不可：
       *   screencapturekit-audio-capture —— 本体（dist + prebuilds）
       *   node-gyp-build                 —— 它用它在运行时定位 .node
       *   ws                             —— dist/index.js 顶层就 require('./service')，服务端起 ws
       */
      ...['screencapturekit-audio-capture', 'node-gyp-build', 'ws'].map(name => ({
        from: path.join(root, 'node_modules', name),
        to: `sck/node_modules/${name}`,
      })),
    ],
    // NowPlaying.exe 在 mac 包里没有任何用处（也编不出来了），不带。
    //
    // 但 audiotee 必须**解到 asar 外面**：它是可执行文件，被塞进 asar 之后没法 spawn
    // （Electron 只会把它当成一段压缩数据）。electron/audio-tap.cjs 的 binaryPath()
    // 会把 app.asar/ 换回 app.asar.unpacked/ 去找它。
    asarUnpack: ['electron/vendor/audiotee'],
    mac: {
      target: 'dir',
      category: 'public.app-category.music',
      // 512×512 的 PNG。electron-builder 会自己转成 .icns；
      // 项目里没有 1024 的原图，先这样，图标糊不糊等上手看了再决定要不要重画。
      icon: path.join(root, 'build/icon.png'),
      // 使用本地 ad-hoc 签名。null 会跳过签名，改名后的 Electron 包无法通过完整性校验。
      identity: '-',
      notarize: false,
      preAutoEntitlements: false,
      entitlements: path.join(root, 'build/entitlements.mac.plist'),
      // 这几句会原样显示在 macOS 的授权弹窗上，所以必须说清「用来干什么」，
      // 不能留 electron-builder 的默认值（那里只有一句 "This app needs access
      // to audio capture"，用户只能看到一个要权限但不知道为什么的框）。
      //
      // extendInfo 是**合并**进 Info.plist，不是替换——实际打包验证过：相机与
      // 蓝牙那几条 electron-builder 的模板默认值仍然留在里面。它们不会被问到
      // （这个应用一件都不做），也就不值得为删掉它们去改 build 模板的优先级；
      // 真要清净，得用 afterPack 钩子重写 Info.plist，为几行不会被看到的字符串
      // 增加一条打包期代码路径，不划算。
      extendInfo: {
        NSAppleEventsUsageDescription:
          '点按播放器音量时，允许 Raven Ambient 读取和调整当前播放器的音量。',
        NSAudioCaptureUsageDescription:
          '打开「外部音乐」时，用它抓取播放器正在播放的声音，好让环境音自动避让。不录音，不上传。',
        NSMicrophoneUsageDescription:
          '只有在「外部音乐」需要确认音频输入时才会用到。不录音，不上传。',
      },
    },
  };
  fs.writeFileSync(
    path.join(input, 'package.json'),
    JSON.stringify({ name, version, description, author, main, type, private: true, build }, null, 2),
    'utf8',
  );

  execFileSync(process.execPath,
    [path.join(root, 'node_modules/electron-builder/cli.js'), '--projectDir', input, '--mac', '--' + ARCH, '--dir'],
    { cwd: input, stdio: 'inherit' });
}

try {
  packageApp();
} finally {
  fs.rmSync(input, { recursive: true, force: true });
}
const app = path.join(outDir, 'Raven Ambient.app');
checkApp(app);
console.log('已生成并校验', app);
if (process.env.MAC_ZIP === '1') {
  const zipPath = path.join(root, 'release', 'Raven-Ambient-' + pkg.version + '-mac-' + ARCH + '.zip');
  // 保留 Framework 的相对符号链接，压缩失败时旧包仍可使用。
  const temp = zipPath + '.tmp-' + process.pid;
  const extracted = fs.mkdtempSync(path.join(stageRoot, 'verify-mac-'));
  const share = fs.mkdtempSync(path.join(stageRoot, 'mac-share-'));
  const shareRoot = path.join(share, 'Raven Ambient');
  try {
    // 使用说明和配图跟 .app 并排装在顶层，不往 app 包里塞文件——那会破坏 ad-hoc 签名。
    fs.mkdirSync(shareRoot);
    execFileSync('/usr/bin/ditto', [app, path.join(shareRoot, 'Raven Ambient.app')], { stdio: 'inherit' });
    fs.copyFileSync(path.join(root, 'docs', '使用说明.html'), path.join(shareRoot, '使用说明.html'));
    fs.cpSync(path.join(root, 'docs', 'images'), path.join(shareRoot, 'images'), {
      recursive: true,
      filter: source => path.basename(source) !== '06-settings.png',
    });
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', shareRoot, temp], { stdio: 'inherit' });
    markUtf8NameFlags(temp);
    execFileSync('/usr/bin/ditto', ['-x', '-k', temp, extracted], { stdio: 'inherit' });
    const extractedRoot = path.join(extracted, 'Raven Ambient');
    checkApp(path.join(extractedRoot, 'Raven Ambient.app'));
    fs.accessSync(path.join(extractedRoot, '使用说明.html'));
    fs.accessSync(path.join(extractedRoot, 'images', '00-cover-0.5.0.jpg'));
    fs.renameSync(temp, zipPath);
  } finally {
    fs.rmSync(extracted, { recursive: true, force: true });
    fs.rmSync(share, { recursive: true, force: true });
    fs.rmSync(temp, { force: true });
  }
  console.log('已生成', zipPath);
}
