# 这份二进制是哪来的

`ApplicationLoopback.exe` 取自 npm 包 `application-loopback@1.2.7`
（https://www.npmjs.com/package/application-loopback，作者 WerdoxDev，MIT）。

它做的事：用 WASAPI process loopback（Windows 11，旧版按实际支持情况检测）抓指定进程树的音频，
把裸 PCM 从 stdout 吐出来。系统 API 是 C++ COM，Node 够不到，所以只能借一个可执行文件。

我们只用官方预编译的这份，没有改源码——本机没有 MSVC（`where cl` 空），改不了也编不出来。

调用约定（实测，README 里没写）：pid 走 **argv**，且 **stdin 必须保持打开**
（它抓完会 `getchar()`；stdin 一关就直接 `Error reading input from getchar.` 退出，0 字节）。
格式：48000Hz / 2 声道 / int16 小端裸 PCM。详见 `electron/system-audio-win.cjs` 顶部注释。

许可证见同目录 `LICENSE`（MIT）。
