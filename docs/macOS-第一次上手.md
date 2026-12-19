# macOS 第一次上手

## 1. 打开 Mac 版

在 Apple Silicon Mac 上，解压 [Releases](https://github.com/DumbRaven/raven-ambient/releases/latest) 里的 `Raven-Ambient-*-mac-arm64.zip`，把 `Raven Ambient.app` 拖进「应用程序」。首次打开若被系统拦下，可在「系统设置 → 隐私与安全性」里点「仍要打开」。

点「放入第一张唱片」或「再收藏一个声音」。导入默认选中环境音，本地模式可以改选音乐唱片。已下载 Mac 版的用户可直接看[第 3 节](#3-先确认这三件事有效)。

> **从 0.4 升级到 0.5.0** 时，如果改过系统或播放器的输出，请先改回实际使用的音箱或耳机。

## 2. 从源码打包（可选）

准备 Node.js 24 和 Xcode Command Line Tools。打包时用系统 clang 编译查询活跃音频输出的辅助程序。在终端运行 `xcrun --find clang` 可确认工具路径，缺少工具时运行 `xcode-select --install`。

```bash
git clone https://github.com/DumbRaven/raven-ambient.git
cd raven-ambient
npm ci
npm run package:mac
```

产物在 `release/mac-arm64/Raven Ambient.app`。需要压缩包时用 `MAC_ZIP=1 npm run package:mac`。构建脚本会对应用做本地临时签名（ad-hoc），解压后再次校验签名、识别组件和音频工具。此签名用于完整性检查，首次打开时系统仍可能要求手动确认。

## 3. 先确认这三件事有效

1. **唱片柜能出声**。选一张本地唱片，在播放卡上点「播放」。
2. **番茄钟小窗**。进专注页开始计时，确认小窗浮在别的窗口上面。
3. **外部音乐**。在 Spotify 或 Apple Music 放一首歌，选好环境音，打开「设置 → 外部音乐模式」。

**听环境音有没有退让。** Mac 优先用 ScreenCaptureKit（SCK，macOS 13+）。首次使用时，去「系统设置 → 隐私与安全性 → 录屏与系统录音」，在「屏幕与系统录音」一栏打开 Raven Ambient，退出再重开。看设置里的电平是否随音乐变化。只有原生方式不可用时才尝试已安装的虚拟声卡。

**看「正在听」有没有歌名和封面。** 播放器需支持系统媒体控制。macOS 15 起可用内置的 `media-control` 0.9.1。macOS 13 至 14.1 需安装兼容版才能识别播放器。macOS 14.2 至 14.x 缺少该组件时，Raven 可根据 Core Audio 的输出列表跟随唯一活跃的已知播放器，显示歌名、封面和切歌仍需该组件。

**调播放器音量。** 在播放卡或设置里点「调节 Apple Music 音量」或「调节 Spotify 音量」。首次按提示允许 Raven 通过「自动化」控制该播放器。其他情况请在播放器里调。「定时休息」到点只停 Raven 自己的声音。

## 4. 顺手记三个数（开发自测）

| 记什么 | 怎么量 |
| --- | --- |
| 冷启动到能点 | 秒表，双击图标 → 界面出来能点为止 |
| 空转内存 | 活动监视器里找 Raven Ambient，「内存」那一列 |
| 切歌掉不掉帧 | 看唱盘转动和封套换色有没有顿感 |

`tools/probe/` 的像素基线需要图形界面。真机测过的项目和数字见 [macOS 实测记录](macOS-实测记录.md)。

真机上还可以看一下 Dock 图标的清晰度、番茄钟小窗的置顶效果和桌面放映窗在多屏、全屏下的位置。
