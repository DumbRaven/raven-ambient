// Core Audio 提供「有活跃输出」的进程，ScreenCaptureKit 的应用清单只说明能否抓取。
// 只读进程属性，音频样本由主进程选定目标后单独获取。
#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#include <poll.h>
#include <unistd.h>

static AudioObjectPropertyAddress addressFor(AudioObjectPropertySelector selector) {
    return (AudioObjectPropertyAddress){selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
}

static BOOL readProperty(AudioObjectID object, AudioObjectPropertySelector selector, UInt32 size, void *value) {
    AudioObjectPropertyAddress address = addressFor(selector);
    return AudioObjectGetPropertyData(object, &address, 0, NULL, &size, value) == noErr;
}

static NSArray<NSString *> *activeOutputs(void) {
    if (@available(macOS 14.2, *)) {
        // macOS 14.2 引入进程输出查询。
    } else {
        return @[];
    }
    AudioObjectPropertyAddress list = addressFor(kAudioHardwarePropertyProcessObjectList);
    UInt32 bytes = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &list, 0, NULL, &bytes) != noErr || !bytes) return @[];
    NSMutableData *storage = [NSMutableData dataWithLength:bytes];
    AudioObjectID *processes = storage.mutableBytes;
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &list, 0, NULL, &bytes, processes) != noErr) return @[];

    NSMutableSet<NSString *> *bundles = [NSMutableSet set];
    for (UInt32 i = 0; i < bytes / sizeof(AudioObjectID); i++) {
        UInt32 running = 0;
        if (!readProperty(processes[i], kAudioProcessPropertyIsRunningOutput, sizeof(running), &running) || !running) continue;
        CFStringRef bundle = NULL;
        if (readProperty(processes[i], kAudioProcessPropertyBundleID, sizeof(bundle), &bundle) && bundle) {
            NSString *identifier = CFBridgingRelease(bundle);
            if (identifier.length) [bundles addObject:identifier];
        }
    }
    return [bundles.allObjects sortedArrayUsingSelector:@selector(compare:)];
}

int main(void) {
    // 单个辅助进程常驻，只在输出列表变化时通知。父进程退出会关闭 stdin。
    struct pollfd input = {.fd = STDIN_FILENO, .events = POLLIN};
    NSData *last = nil;
    do {
        @autoreleasepool {
            NSData *payload = [NSJSONSerialization dataWithJSONObject:activeOutputs() options:0 error:NULL];
            if (payload && ![payload isEqualToData:last]) {
                fwrite(payload.bytes, 1, payload.length, stdout);
                putchar('\n');
                fflush(stdout);
                last = payload;
            }
        }
    } while (poll(&input, 1, 1500) == 0);
    return 0;
}
