// 打 macOS 版，产物是 release/mac-arm64/Raven Ambient.app，双击就能开。
//
// 和 package-win.cjs 是同一套思路（临时暂存目录 → electron-builder → 收产物），
// 但有三处不能照抄：
//
//   1. **不需要「文件被占用」那套绕行**。那是 Windows 的 unlink/EBUSY 问题，
//      mac 上删一个正在跑的 .app 也会失败，但用户那边是「把 .app 拖进废纸篓」，
//      不经过这个脚本；这里只要能覆盖写就行。
//   2. **不裁 dll**。dxcompiler.dll 那两条是 Windows 专有的着色器编译器。
//   3. **签名身份是 null（ad-hoc）**。没有 Apple 开发者证书，只能用 ad-hoc 签名：
//      `.app` 能在本机跑，但拷到别的 Mac 上会被 Gatekeeper 拦一次
//      （右键 → 打开，或 `xattr -dr com.apple.quarantine`）。
//      这是有意取舍——正式分发要 99 美元/年的开发者账号，等确实要发再说。
//
// 架构固定 arm64：用户的机器是 M6。要出 Intel 版改这里就行。
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const stageRoot = path.join(root, '.qa');
fs.mkdirSync(stageRoot, { recursive: true });

const ARCH = 'arm64';
const outDir = path.join(root, 'release', `mac-${ARCH}`);

const input = fs.mkdtempSync(path.join(stageRoot, 'package-mac-'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const electronVersion = JSON.parse(
  fs.readFileSync(path.join(root, 'node_modules/electron/package.json'), 'utf8'),
).version;

for (const folder of ['dist', 'electron']) {
  fs.cpSync(path.join(root, folder), path.join(input, folder), { recursive: true, errorOnExist: true });
}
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
     * 少一个的表现都只是 `Cannot find module`，然后静默退回虚拟声卡那条老路。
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
    // ad-hoc 签名：没有开发者证书时的唯一选择。写 null 而不是去掉这个字段——
    // 去掉的话 electron-builder 会去找钥匙串里的证书，找不到就报错。
    identity: null,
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

const result = spawnSync(
  process.execPath,
  [path.join(root, 'node_modules/electron-builder/cli.js'), '--projectDir', input, '--mac', `--${ARCH}`, '--dir'],
  { cwd: input, stdio: 'inherit' },
);
fs.rmSync(input, { recursive: true, force: true });
if (result.error) throw result.error;

if (result.status === 0) {
  const app = path.join(outDir, 'Raven Ambient.app');
  if (!fs.existsSync(app)) {
    console.error(`打包返回成功但没找到 ${app}`);
    process.exitCode = 1;
  } else {
    console.log('已生成', app);
    // `MAC_ZIP=1` 时顺手打一个 zip，给「发给别人」用。
    //
    // 不交给 electron-builder 的 zip target，是因为它的 zip 目标是给自动更新用的
    // （会额外写 latest-mac.yml、并且对 asar 之外的文件有自己的一套规则）；
    // 这里要的就是「把 .app 原样装进一个压缩包」，`ditto` 是 macOS 自带、能保留
    // 资源分支和符号链接的正确做法（`zip -r` 会丢掉扩展属性，解出来的 .app
    // 可能直接跑不起来）。
    if (process.env.MAC_ZIP === '1') {
      const version = pkg.version;
      const zipPath = path.join(root, 'release', `Raven-Ambient-${version}-mac-${ARCH}.zip`);
      fs.rmSync(zipPath, { force: true });
      const zip = spawnSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zipPath], {
        stdio: 'inherit',
      });
      if (zip.error) throw zip.error;
      if (zip.status !== 0) {
        console.error('ditto 打 zip 失败');
        process.exitCode = zip.status ?? 1;
      } else {
        console.log('已生成', zipPath);
      }
    }
  }
}

process.exitCode = result.status ?? 1;
