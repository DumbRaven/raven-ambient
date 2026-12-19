// Windows 音量合成器中的应用会话。命令只做一次读或写，退出时一起释放 COM 引用。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

static class SessionVolume {
    // 只声明用到的方法及之前的 vtable 槽位，顺序见 mmdeviceapi.h、audiopolicy.h、audioclient.h。
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class DeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        void EnumAudioEndpoints(int flow, int state, out IMMDeviceCollection devices);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection {
        void GetCount(out int count);
        void Item(int index, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        void Activate(ref Guid iid, int context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object result);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2 {
        void GetAudioSessionControl();
        void GetSimpleAudioVolume();
        void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator {
        void GetCount(out int count);
        void GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2 {
        void GetState(out int state);
        void GetDisplayName();
        void SetDisplayName();
        void GetIconPath();
        void SetIconPath();
        void GetGroupingParam();
        void SetGroupingParam();
        void RegisterAudioSessionNotification();
        void UnregisterAudioSessionNotification();
        void GetSessionIdentifier();
        void GetSessionInstanceIdentifier();
        // 多进程共用的会话返回 AUDCLNT_S_NO_SINGLE_PROCESS，不能只按第一个 PID 修改它。
        [PreserveSig] int GetProcessId(out int pid);
    }

    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ISimpleAudioVolume {
        void SetMasterVolume(float volume, IntPtr eventContext);
        void GetMasterVolume(out float volume);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry {
        public int size, usage, pid;
        public IntPtr heap;
        public int module, threads, parentPid, priority, flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
    }

    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(int flags, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    // Chrome 等把音轨交给同名子进程。只接受当前进程树内、镜像路径也相同的会话，
    // 避免碰到同名的第二份播放器，或从浏览器启动的其他程序。
    static HashSet<int> PlayerPids(int root, string name) {
        const int SnapshotProcesses = 2;
        var ids = new HashSet<int> { root };
        var children = new Dictionary<int, int>();
        IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
        if (snapshot == new IntPtr(-1)) return ids;
        try {
            var entry = new ProcessEntry { size = Marshal.SizeOf(typeof(ProcessEntry)) };
            if (Process32First(snapshot, ref entry)) {
                do {
                    if (String.Equals(entry.name, name, StringComparison.OrdinalIgnoreCase)) children[entry.pid] = entry.parentPid;
                } while (Process32Next(snapshot, ref entry));
            }
        } finally { CloseHandle(snapshot); }
        int before;
        do {
            before = ids.Count;
            foreach (var pair in children) if (ids.Contains(pair.Value)) ids.Add(pair.Key);
        } while (before != ids.Count);
        return ids;
    }

    static bool SamePlayer(int pid, string image) {
        try {
            using (var player = Process.GetProcessById(pid)) {
                return String.Equals(player.MainModule.FileName, image, StringComparison.OrdinalIgnoreCase);
            }
        } catch { return false; } // 子进程退出或受保护，无法核实来源。
    }

    static List<ISimpleAudioVolume> FindSessions(HashSet<int> ids, string image) {
        // 音乐软件可能明确选了蓝牙耳机或 HDMI，不能只问系统默认设备。
        IMMDeviceCollection devices;
        const int Render = 0, ActiveDevice = 1, AllContexts = 23, ActiveSession = 1;
        var enumerator = (IMMDeviceEnumerator)new DeviceEnumerator();
        enumerator.EnumAudioEndpoints(Render, ActiveDevice, out devices);
        int count;
        devices.GetCount(out count);
        var targets = new List<ISimpleAudioVolume>();
        for (int i = 0; i < count; i++) {
            try {
                IMMDevice device;
                devices.Item(i, out device);
                Guid iid = typeof(IAudioSessionManager2).GUID;
                object manager;
                device.Activate(ref iid, AllContexts, IntPtr.Zero, out manager);
                IAudioSessionEnumerator sessions;
                ((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions);
                int total;
                sessions.GetCount(out total);
                for (int j = 0; j < total; j++) {
                    object session;
                    sessions.GetSession(j, out session);
                    var control = (IAudioSessionControl2)session;
                    int pid, state;
                    if (control.GetProcessId(out pid) != 0 || !ids.Contains(pid)) continue;
                    control.GetState(out state);
                    if (state == ActiveSession && SamePlayer(pid, image)) targets.Add((ISimpleAudioVolume)session);
                }
            } catch (COMException) { /* 拔掉耳机或播放会话已消失，继续看其他输出 */ }
        }
        return targets;
    }

    public static int Run(string[] args) {
        int pid, percent = 0;
        if ((args.Length != 3 && args.Length != 4) || !int.TryParse(args[1], out pid) || pid <= 0) return 1;
        bool write = args.Length == 4;
        if (write && (!int.TryParse(args[3], out percent) || percent < 0 || percent > 100)) return 1;
        try {
            using (var player = Process.GetProcessById(pid)) {
                string image = player.MainModule.FileName;
                if (!String.Equals(Path.GetFileName(image), args[2], StringComparison.OrdinalIgnoreCase)) return 2;
                var sessions = FindSessions(PlayerPids(pid, args[2]), image);
                if (sessions.Count == 0 || player.HasExited) return 2;
                float actual = 0;
                foreach (var volume in sessions) {
                    if (write) volume.SetMasterVolume(percent / 100f, IntPtr.Zero);
                    float level;
                    volume.GetMasterVolume(out level);
                    actual = Math.Max(actual, level);
                }
                Console.WriteLine((int)Math.Round(actual * 100));
                return 0;
            }
        } catch (Exception) { return 2; } // 主进程把失败显示成不可调节。
    }
}
