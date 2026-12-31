#import <Foundation/Foundation.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <VideoToolbox/VideoToolbox.h>
#import <IOSurface/IOSurface.h>
#import <ImageIO/ImageIO.h>
#import <objc/message.h>
#import <mach/mach_time.h>
#import <dlfcn.h>
#import <poll.h>
#import <signal.h>
#import <stdatomic.h>
#import <unistd.h>
#import <fcntl.h>
#import <errno.h>
#import <sys/socket.h>
#import "TouchSample.h"

static volatile sig_atomic_t stopping = 0;
static int exitCode = 0;

static void stopSignal(int number) { stopping = 1; }

static void diagnostic(NSDictionary *event) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
    flockfile(stderr);
    fwrite(data.bytes, 1, data.length, stderr);
    fputc('\n', stderr);
    fflush(stderr);
    funlockfile(stderr);
}

static void fail(NSString *message) {
    diagnostic(@{@"event": @"error", @"message": message});
    exitCode = 1;
    stopping = 1;
}

static id objectMessage(id target, const char *selector) {
    return ((id(*)(id, SEL))objc_msgSend)(target, sel_registerName(selector));
}

static double ticksPerMillisecond(void) {
    static double rate;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        mach_timebase_info_data_t timebase;
        mach_timebase_info(&timebase);
        rate = 1e6 * timebase.denom / timebase.numer;
    });
    return rate;
}

static double milliseconds(uint64_t ticks) { return ticks / ticksPerMillisecond(); }
static uint64_t afterMilliseconds(uint64_t start, double ms) { return start + (uint64_t)(ms * ticksPerMillisecond()); }

static BOOL writeBytes(const void *bytes, size_t length) {
    const uint8_t *cursor = bytes;
    while (length && !stopping) {
        ssize_t written = write(STDOUT_FILENO, cursor, length);
        if (written > 0) { cursor += written; length -= written; continue; }
        if (written < 0 && errno == EINTR) continue;
        if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd descriptor = { STDOUT_FILENO, POLLOUT, 0 };
            if (poll(&descriptor, 1, 100) >= 0) continue;
            if (errno == EINTR) continue;
        }
        stopping = 1;
        return NO;
    }
    return length == 0;
}

static NSString *developerDirectory(void) {
    NSString *configured = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"];
    if (configured.length) return configured;
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
    task.arguments = @[@"-p"];
    NSPipe *output = [NSPipe pipe];
    task.standardOutput = output;
    task.standardError = [NSPipe pipe];
    if (![task launchAndReturnError:nil]) return nil;
    [task waitUntilExit];
    if (task.terminationStatus) return nil;
    NSString *selected = [[NSString alloc] initWithData:[output.fileHandleForReading readDataToEndOfFile] encoding:NSUTF8StringEncoding];
    return [selected stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

// Let the selected Xcode build its own HID packets. The first two arguments
// are pixel locations, one per finger. The framework owns the payload layout.
typedef struct IndigoMessage IndigoMessage;
typedef IndigoMessage *(*IndigoMouseFunction)(CGPoint *first, CGPoint *second, uint32_t target, NSUInteger eventType, CGSize displaySize, NSUInteger edge);
typedef IndigoMessage *(*IndigoHIDFunction)(uint32_t target, uint32_t page, uint32_t usage, uint32_t operation);
static const uint32_t IndigoDigitizerTarget = 0x32;

// A single sample is in flight. Losing its reply is an uncertain delivery,
// so close this route instead of trying another input method.
static BOOL touchReply(int fd, char expected) {
    struct pollfd reader = {fd, POLLIN, 0};
    char reply;
    return poll(&reader, 1, 1000) > 0 && read(fd, &reply, 1) == 1 && reply == expected;
}

typedef struct { uint64_t submitted; uint64_t id; uint64_t capturedAtUnixMs; } CapturedFrame;

@class SimulatorStream;
static void compressedFrame(void *context, void *sourceContext, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample);

@interface SimulatorStream : NSObject {
    id serviceContext;
    id device;
    id deviceIO;
    id screen;
    NSUUID *registration;
    dispatch_queue_t queue;
    dispatch_source_t timer;
    dispatch_semaphore_t encoderPermit;
    CVPixelBufferRef latestBuffer;
    VTCompressionSessionRef compression;
    CIContext *imageContext;
    CGColorSpaceRef colorSpace;
    NSInteger maxDimension;
    double maxFPS;
    uint32_t orientation;
    size_t encodedWidth;
    size_t encodedHeight;
    size_t sourceWidth;
    size_t sourceHeight;
    uint32_t encodedOrientation;
    BOOL hardwareAccelerated;
    CMVideoCodecType codecType;
    NSString *codec;
    CFAbsoluteTime startedAt;
    uint64_t submittedFrames;
    uint64_t emittedFrames;
    // Damage-driven encoding state; owned by `queue`.
    BOOL attached;
    BOOL pendingFrame;
    BOOL deferredFrame;
    BOOL forceKeyFrame;
    BOOL damagedSinceKeyFrame;
    CFAbsoluteTime lastEncodedAt;
    CFAbsoluteTime lastKeyFrameAt;
    uint64_t keyFrames;
    uint64_t lastDamageAt;
    double encodeLatencyTotal;
    double encodeLatencyMax;
    // Live input state; owned by `inputQueue`.
    dispatch_queue_t inputQueue;
    id hidClient;
    NSFileHandle *touchSocket;
    IndigoMouseFunction mouseMessage;
    IndigoHIDFunction hidMessage;
    BOOL touching;
    BOOL paired;
    dispatch_block_t pendingTap;
    NSUInteger touchEdge;
    uint64_t nextDragAt;
    BOOL batchFailed;
    CGPoint touchPoint;
    CGPoint secondPoint;
    uint32_t gestureOrientation;
    _Atomic uint32_t touchOrientation;
    _Atomic uint32_t surfaceWidth;
    _Atomic uint32_t surfaceHeight;
}
- (BOOL)startWithUDID:(NSString *)udid developerDirectory:(NSString *)developer maxDimension:(NSInteger)maximum maxFPS:(double)fps codecType:(CMVideoCodecType)type;
- (void)emitSample:(CMSampleBufferRef)sample status:(OSStatus)status capture:(CapturedFrame *)capture;
- (void)finishedFrameSubmittedAt:(uint64_t)submitted;
- (void)stop;
@end

static BOOL observeOnly = NO;

@implementation SimulatorStream

- (BOOL)startWithUDID:(NSString *)udid developerDirectory:(NSString *)developer maxDimension:(NSInteger)maximum maxFPS:(double)fps codecType:(CMVideoCodecType)type {
    codecType = type;
    maxFPS = fps;
    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW | RTLD_GLOBAL)) {
        fail([NSString stringWithFormat:@"Cannot load CoreSimulator: %s", dlerror()]);
        return NO;
    }
    NSError *error = nil;
    Class contextClass = NSClassFromString(@"SimServiceContext");
    serviceContext = ((id(*)(id, SEL, id, long long, NSError **))objc_msgSend)([contextClass alloc], sel_registerName("initWithDeveloperDir:connectionType:error:"), developer, 0, &error);
    if (!serviceContext) { fail(error.localizedDescription ?: @"Cannot create CoreSimulator service context."); return NO; }
    id deviceSet = ((id(*)(id, SEL, NSError **))objc_msgSend)(serviceContext, sel_registerName("defaultDeviceSetWithError:"), &error);
    if (!deviceSet) { fail(error.localizedDescription ?: @"Cannot read simulator device set."); return NO; }
    for (id candidate in objectMessage(deviceSet, "devices")) {
        NSUUID *identifier = objectMessage(candidate, "UDID");
        if ([identifier.UUIDString caseInsensitiveCompare:udid] == NSOrderedSame) { device = candidate; break; }
    }
    if (!device) { fail([NSString stringWithFormat:@"Simulator %@ is unavailable.", udid]); return NO; }
    if (![objectMessage(device, "stateString") isEqualToString:@"Booted"]) { fail(@"Boot the simulator before starting its live display."); return NO; }
    deviceIO = objectMessage(device, "io");
    uint32_t selectedID = UINT32_MAX;
    for (id port in objectMessage(deviceIO, "ioPorts")) {
        id descriptor = objectMessage(port, "descriptor");
        if (![descriptor respondsToSelector:sel_registerName("screenProperties")]) continue;
        id properties = objectMessage(descriptor, "screenProperties");
        uint32_t identifier = ((uint32_t(*)(id, SEL))objc_msgSend)(properties, sel_registerName("screenID"));
        if (identifier > 0 && identifier < selectedID) { screen = descriptor; selectedID = identifier; }
    }
    if (!screen || ![screen respondsToSelector:sel_registerName("registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:")]) {
        fail(@"CoreSimulator did not expose a live primary screen."); return NO;
    }
    if (observeOnly) inputQueue = dispatch_queue_create("sim-stage.observer-commands", DISPATCH_QUEUE_SERIAL);
    else [self prepareInputWithDeveloperDirectory:developer];
    maxDimension = maximum;
    orientation = 1;
    if (!observeOnly) imageContext = [CIContext contextWithOptions:@{ kCIContextCacheIntermediates: @NO }];
    if (!observeOnly) colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    queue = dispatch_queue_create("sim-stage.simulator-video", DISPATCH_QUEUE_SERIAL);
    encoderPermit = dispatch_semaphore_create(2);
    registration = [NSUUID UUID];
    startedAt = CFAbsoluteTimeGetCurrent();
    __weak SimulatorStream *weakSelf = self;
    // The frame callback fires only when the simulator renders a changed frame.
    ((void(*)(id, SEL, id, id, id, id, id))objc_msgSend)(screen, sel_registerName("registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:"), registration, queue,
        ^{ [weakSelf receiveFrame]; },
        ^(id surface, id maskedSurface) { [weakSelf receiveSurface:(__bridge IOSurfaceRef)surface]; },
        ^(id properties) { [weakSelf receiveProperties:properties]; });
    dispatch_sync(queue, ^{
        [self receiveProperties:objectMessage(self->screen, "screenProperties")];
        self->attached = YES;
        self->forceKeyFrame = YES;
        [self encodeLatestFrame];
    });
    // Damage arrives independently. Idle refresh stays below two seconds,
    // allowing a missed frame plus transport time inside the 5s watchdog.
    if (!observeOnly) {
        timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, queue);
        dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 2), NSEC_PER_SEC / 2, NSEC_PER_MSEC * 10);
        dispatch_source_set_event_handler(timer, ^{ @autoreleasepool { [weakSelf idleRefresh]; } });
        dispatch_resume(timer);
    }
    diagnostic(@{@"event": @"attached", @"udid": udid, @"screenID": @(selectedID), @"fps": @(maxFPS), @"format": codecType == kCMVideoCodecType_HEVC ? @"hevc-annex-b" : @"h264-annex-b", @"framing": @"uint32be-length-id-capture-unix-ms"});
    return YES;
}

- (void)prepareInputWithDeveloperDirectory:(NSString *)developer {
    inputQueue = dispatch_queue_create("sim-stage.simulator-input", DISPATCH_QUEUE_SERIAL);
    NSArray<NSString *> *paths = @[
        [[developer stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"SharedFrameworks/SimulatorKit.framework/SimulatorKit"],
        [developer stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"],
    ];
    BOOL loaded = NO;
    for (NSString *path in paths) if ((loaded = dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_GLOBAL) != NULL)) break;
    NSString *message = nil;
    Class clientClass = NSClassFromString(@"SimulatorKit.SimDeviceLegacyHIDClient");
    mouseMessage = (IndigoMouseFunction)dlsym(RTLD_DEFAULT, "IndigoHIDMessageForMouseNSEvent");
    hidMessage = (IndigoHIDFunction)dlsym(RTLD_DEFAULT, "IndigoHIDMessageForHIDArbitrary");
    if (!loaded) message = [NSString stringWithFormat:@"Cannot load SimulatorKit: %s", dlerror()];
    else if (!clientClass || !mouseMessage || !hidMessage) message = @"SimulatorKit does not expose simulator touch input.";
    else {
        NSError *error = nil;
        hidClient = ((id(*)(id, SEL, id, NSError **))objc_msgSend)([clientClass alloc], sel_registerName("initWithDevice:error:"), device, &error);
        if (!hidClient) message = error.localizedDescription ?: @"Cannot connect simulator touch input.";
    }
    // Start the guest alongside the encoder, ahead of the first input command.
    dispatch_async(inputQueue, ^{
        NSString *error = message;
        @try {
            id runtime = objectMessage(self->device, "runtime");
            if (!error && [objectMessage(runtime, "platformIdentifier") isEqual:@"com.apple.platform.iphonesimulator"] &&
                [objectMessage(runtime, "versionString") integerValue] >= 27)
                error = [self connectTouchscreen];
        } @catch (NSException *exception) {
            error = exception.reason ?: @"Cannot connect simulator touch input.";
        }
        if (error) self->hidClient = nil;
        diagnostic(error ? @{@"event": @"input", @"available": @NO, @"message": error} : @{@"event": @"input", @"available": @YES});
    });
}

- (NSString *)connectTouchscreen {
    id properties = objectMessage(screen, "screenProperties");
    SEL spawn = sel_registerName("spawnWithPath:options:terminationQueue:terminationHandler:error:");
    if (![properties respondsToSelector:sel_registerName("uniqueId")] || ![device respondsToSelector:spawn])
        return @"Xcode did not expose the simulator touchscreen.";
    NSString *display = objectMessage(properties, "uniqueId");
    if (![display isKindOfClass:NSString.class] || !display.length) return @"The simulator screen has no identifier.";
    NSString *path = [NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"simulator-touch"];
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return @"Unable to open the simulator touch connection.";
    NSFileHandle *socket = [[NSFileHandle alloc] initWithFileDescriptor:pair[0] closeOnDealloc:YES];
    NSError *error = nil;
    pid_t pid;
    @try {
        NSDictionary *options = @{@"arguments": @[path, display], @"stdin": @(pair[1]), @"stdout": @(pair[1])};
        pid = ((pid_t(*)(id, SEL, id, id, dispatch_queue_t, id, NSError **))objc_msgSend)(
            device, spawn, path, options, dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), nil, &error);
    } @finally { close(pair[1]); }
    if (pid <= 0) return error.localizedDescription ?: @"Unable to start simulator touch input.";
    if (!touchReply(socket.fileDescriptor, 'R')) return @"The selected simulator screen has no active touchscreen.";
    touchSocket = socket;
    return nil;
}

- (void)receiveProperties:(id)properties {
    lastDamageAt = mach_absolute_time();
    if ([properties respondsToSelector:sel_registerName("uiOrientation")]) orientation = ((uint32_t(*)(id, SEL))objc_msgSend)(properties, sel_registerName("uiOrientation"));
    if (attached) { damagedSinceKeyFrame = YES; [self encodeLatestFrame]; }
}

- (void)receiveSurface:(IOSurfaceRef)surface {
    lastDamageAt = mach_absolute_time();
    if (observeOnly) return; // Settling needs the callback, not a retained screen buffer.
    if (latestBuffer) { CVPixelBufferRelease(latestBuffer); latestBuffer = nil; }
    if (!surface || stopping) return;
    OSStatus status = CVPixelBufferCreateWithIOSurface(kCFAllocatorDefault, surface, (__bridge CFDictionaryRef)@{ (id)kCVPixelBufferMetalCompatibilityKey: @YES }, &latestBuffer);
    if (status != kCVReturnSuccess) { fail([NSString stringWithFormat:@"Cannot bind simulator IOSurface (%d).", status]); return; }
    atomic_store(&surfaceWidth, (uint32_t)IOSurfaceGetWidth(surface));
    atomic_store(&surfaceHeight, (uint32_t)IOSurfaceGetHeight(surface));
    if (attached) { forceKeyFrame = YES; [self encodeLatestFrame]; }
}

- (void)receiveFrame {
    lastDamageAt = mach_absolute_time();
    damagedSinceKeyFrame = YES;
    [self encodeLatestFrame];
}

- (void)idleRefresh {
    if (stopping) return;
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    if (!latestBuffer) {
        if (now - startedAt > 10) fail(@"Timed out waiting for a simulator IOSurface.");
        return;
    }
    if (now - lastEncodedAt >= 1.5) [self encodeLatestFrame];
}

- (BOOL)configureEncoderWithWidth:(size_t)width height:(size_t)height {
    if (compression) { VTCompressionSessionCompleteFrames(compression, kCMTimeInvalid); VTCompressionSessionInvalidate(compression); CFRelease(compression); compression = nil; }
    encodedWidth = width;
    encodedHeight = height;
    codec = nil;
    BOOL hevc = codecType == kCMVideoCodecType_HEVC;
    NSDictionary *specification = @{ (id)(hevc ? kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder : kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder): @YES };
    // NV12 reduced the complete HEVC path only at native portrait resolution.
    BOOL nativePortrait = orientation == 1 && width == CVPixelBufferGetWidth(latestBuffer) && height == CVPixelBufferGetHeight(latestBuffer);
    OSType pixelFormat = hevc && nativePortrait ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA;
    NSDictionary *attributes = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(pixelFormat), (id)kCVPixelBufferWidthKey: @(width), (id)kCVPixelBufferHeightKey: @(height), (id)kCVPixelBufferIOSurfacePropertiesKey: @{}, (id)kCVPixelBufferMetalCompatibilityKey: @YES };
    OSStatus status = VTCompressionSessionCreate(kCFAllocatorDefault, (int32_t)width, (int32_t)height, hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264, (__bridge CFDictionaryRef)specification, (__bridge CFDictionaryRef)attributes, nil, compressedFrame, (__bridge void *)self, &compression);
    if (status) { fail([NSString stringWithFormat:@"Cannot create %@ encoder (%d).", hevc ? @"hardware HEVC" : @"H.264", status]); return NO; }
    NSDictionary *properties = @{
        (id)kVTCompressionPropertyKey_RealTime: @YES,
        // The HEVC speed preset blurs small labels at the live stream's bitrate.
        (id)kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality: @(!hevc),
        (id)kVTCompressionPropertyKey_AllowFrameReordering: @NO,
        (id)kVTCompressionPropertyKey_ProfileLevel: (id)(hevc ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_Baseline_AutoLevel),
        (id)kVTCompressionPropertyKey_ExpectedFrameRate: @(MIN(maxFPS, 60)),
        // Keyframes are also requested explicitly for new viewers and while the screen changes.
        (id)kVTCompressionPropertyKey_MaxKeyFrameInterval: @600,
        (id)kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: @10,
        (id)kVTCompressionPropertyKey_MaxFrameDelayCount: @0,
        (id)kVTCompressionPropertyKey_AverageBitRate: @(hevc ? MAX(width * height * 2.4, 1600000) : MAX(width * height * 4, 2600000)),
    };
    status = VTSessionSetProperties(compression, (__bridge CFDictionaryRef)properties);
    if (!status) status = VTCompressionSessionPrepareToEncodeFrames(compression);
    if (status) { fail([NSString stringWithFormat:@"Cannot configure %@ encoder (%d).", hevc ? @"HEVC" : @"H.264", status]); return NO; }
    CFTypeRef accelerated = nil;
    hardwareAccelerated = VTSessionCopyProperty(compression, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, kCFAllocatorDefault, &accelerated) == noErr && accelerated == kCFBooleanTrue;
    if (accelerated) CFRelease(accelerated);
    encodedOrientation = orientation;
    atomic_store(&touchOrientation, orientation);
    forceKeyFrame = YES;
    return YES;
}

- (void)frameDeadlineReached {
    deferredFrame = NO;
    // A newer callback can encode the latest damage before this timer runs.
    if (pendingFrame) [self encodeLatestFrame];
}

- (void)encodeLatestFrame {
    if (observeOnly || stopping || !latestBuffer || !attached) return;
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    CFAbsoluteTime earliest = lastEncodedAt + 1.0 / maxFPS;
    if (now < earliest) {
        pendingFrame = YES;
        if (!deferredFrame) {
            deferredFrame = YES;
            __weak SimulatorStream *weakSelf = self;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((earliest - now) * NSEC_PER_SEC)), queue, ^{
                [weakSelf frameDeadlineReached];
            });
        }
        return;
    }
    // Two frames may be in flight; a frame that arrives meanwhile is encoded when a permit returns.
    if (dispatch_semaphore_wait(encoderPermit, DISPATCH_TIME_NOW)) { pendingFrame = YES; return; }
    pendingFrame = NO;
    uint64_t capturedAtUnixMs = (uint64_t)((CFAbsoluteTimeGetCurrent() + kCFAbsoluteTimeIntervalSince1970) * 1000);
    CIImage *image = [CIImage imageWithCVPixelBuffer:latestBuffer];
    CGImagePropertyOrientation rotation = kCGImagePropertyOrientationUp;
    if (orientation == 2) rotation = kCGImagePropertyOrientationDown;
    else if (orientation == 3) rotation = kCGImagePropertyOrientationRight;
    else if (orientation == 4) rotation = kCGImagePropertyOrientationLeft;
    image = [image imageByApplyingCGOrientation:rotation];
    CGRect extent = image.extent;
    CGFloat scale = maxDimension > 0 ? MIN(1.0, (CGFloat)maxDimension / MAX(extent.size.width, extent.size.height)) : 1.0;
    size_t width = MAX(2, ((size_t)(extent.size.width * scale)) & ~(size_t)1);
    size_t height = MAX(2, ((size_t)(extent.size.height * scale)) & ~(size_t)1);
    if (!compression || encodedWidth != width || encodedHeight != height || encodedOrientation != orientation) {
        if (![self configureEncoderWithWidth:width height:height]) { [self releaseEncoderPermit]; return; }
    }
    sourceWidth = CVPixelBufferGetWidth(latestBuffer);
    sourceHeight = CVPixelBufferGetHeight(latestBuffer);
    CVPixelBufferRef ownedBuffer = nil;
    OSStatus status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, VTCompressionSessionGetPixelBufferPool(compression), &ownedBuffer);
    if (status) { [self releaseEncoderPermit]; fail([NSString stringWithFormat:@"Cannot allocate video frame (%d).", status]); return; }
    image = [image imageByApplyingTransform:CGAffineTransformMakeTranslation(-extent.origin.x, -extent.origin.y)];
    image = [image imageByApplyingTransform:CGAffineTransformMakeScale((CGFloat)width / extent.size.width, (CGFloat)height / extent.size.height)];
    [imageContext render:image toCVPixelBuffer:ownedBuffer bounds:CGRectMake(0, 0, width, height) colorSpace:colorSpace];
    BOOL keyFrame = forceKeyFrame || (damagedSinceKeyFrame && now - lastKeyFrameAt >= 2);
    if (keyFrame) { forceKeyFrame = NO; damagedSinceKeyFrame = NO; lastKeyFrameAt = now; keyFrames++; }
    lastEncodedAt = now;
    NSDictionary *frameProperties = keyFrame ? @{ (id)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES } : nil;
    submittedFrames++;
    CapturedFrame *capture = calloc(1, sizeof(CapturedFrame));
    if (!capture) { CVPixelBufferRelease(ownedBuffer); [self releaseEncoderPermit]; fail(@"Cannot allocate video timing data."); return; }
    capture->submitted = mach_absolute_time();
    capture->id = submittedFrames;
    capture->capturedAtUnixMs = capturedAtUnixMs;
    status = VTCompressionSessionEncodeFrame(compression, ownedBuffer, CMClockGetTime(CMClockGetHostTimeClock()), kCMTimeInvalid, (__bridge CFDictionaryRef)frameProperties, capture, nil);
    CVPixelBufferRelease(ownedBuffer);
    if (status) { free(capture); [self releaseEncoderPermit]; fail([NSString stringWithFormat:@"Cannot encode video frame (%d).", status]); }
}

- (void)releaseEncoderPermit {
    dispatch_semaphore_signal(encoderPermit);
    if (queue) dispatch_async(queue, ^{ if (self->pendingFrame) [self encodeLatestFrame]; });
}

- (void)finishedFrameSubmittedAt:(uint64_t)submitted {
    @synchronized (self) {
        double latency = milliseconds(mach_absolute_time() - submitted);
        encodeLatencyTotal += latency;
        encodeLatencyMax = MAX(encodeLatencyMax, latency);
    }
}

- (void)emitSample:(CMSampleBufferRef)sample status:(OSStatus)status capture:(CapturedFrame *)capture {
    // VideoToolbox may deliver callbacks off the capture queue. Keep each length
    // header and payload together when nonblocking stdout requires several writes.
    @synchronized (self) {
        @autoreleasepool {
            if (status || !sample || stopping) { if (status && !stopping) fail([NSString stringWithFormat:@"Video encoder failed (%d).", status]); [self releaseEncoderPermit]; return; }
            CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, NO);
            CFDictionaryRef attachment = attachments && CFArrayGetCount(attachments) ? CFArrayGetValueAtIndex(attachments, 0) : nil;
            BOOL keyframe = !attachment || CFDictionaryGetValue(attachment, kCMSampleAttachmentKey_NotSync) != kCFBooleanTrue;
            CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sample);
            CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
            const size_t limit = 8 * 1024 * 1024; // Includes metadata, as in AccessUnitReader.
            size_t length = block ? CMBlockBufferGetDataLength(block) : 0;
            if (!format || !length || length > limit) { fail(@"Invalid encoded video frame."); [self releaseEncoderPermit]; return; }
            // Reserve the length prefix and timing envelope once. One pipe
            // write usually transfers a complete frame including its headers.
            NSMutableData *packet = [NSMutableData dataWithCapacity:20 + length];
            packet.length = 20;
            const uint8_t startCode[] = { 0, 0, 0, 1 };
            int headerLength = 0;
            size_t parameterCount = 0;
            BOOL hevc = CMFormatDescriptionGetMediaSubType(format) == kCMVideoCodecType_HEVC;
            OSStatus parameterStatus = hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(format, 0, nil, nil, &parameterCount, &headerLength) : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, 0, nil, nil, &parameterCount, &headerLength);
            if (parameterStatus || (headerLength != 1 && headerLength != 2 && headerLength != 4)) {
                fail(@"Video frame has invalid codec parameters."); [self releaseEncoderPermit]; return;
            }
            if (keyframe) {
                for (size_t index = 0; index < parameterCount; index++) {
                    const uint8_t *parameter = nil;
                    size_t length = 0;
                    parameterStatus = hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(format, index, &parameter, &length, nil, nil) : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, index, &parameter, &length, nil, nil);
                    if (parameterStatus || !parameter || !length || packet.length > limit || length > limit - packet.length) { fail(@"Video frame has invalid codec parameters."); [self releaseEncoderPermit]; return; }
                    [packet appendBytes:startCode length:sizeof(startCode)];
                    [packet appendBytes:parameter length:length];
                    if (index == 0 && !codec && length >= 4) {
                        codec = hevc ? @"hevc" : [NSString stringWithFormat:@"avc1.%02X%02X%02X", parameter[1], parameter[2], parameter[3]];
                        diagnostic(@{@"event": @"configuration", @"width": @(encodedWidth), @"height": @(encodedHeight), @"sourceWidth": @(sourceWidth), @"sourceHeight": @(sourceHeight), @"orientation": @(encodedOrientation), @"hardwareAccelerated": @(hardwareAccelerated), @"fps": @(maxFPS), @"codec": codec, @"format": hevc ? @"hevc-annex-b" : @"h264-annex-b"});
                    }
                }
            }
            // Copy each NAL once, directly out of CoreMedia. This works for
            // fragmented CMBlockBuffers and all supported AVCC header widths.
            size_t offset = 0;
            while (offset < length) {
                uint8_t header[4];
                if ((size_t)headerLength > length - offset || CMBlockBufferCopyDataBytes(block, offset, headerLength, header)) {
                    fail(@"Video frame has a truncated NAL header."); break;
                }
                uint32_t nalLength = 0;
                for (int index = 0; index < headerLength; index++) nalLength = (nalLength << 8) | header[index];
                offset += headerLength;
                if (!nalLength || nalLength > length - offset || packet.length > limit || nalLength > limit - packet.length) {
                    fail(@"Video frame has invalid NAL framing."); break;
                }
                [packet appendBytes:startCode length:sizeof(startCode)];
                NSUInteger start = packet.length;
                [packet increaseLengthBy:nalLength];
                if (CMBlockBufferCopyDataBytes(block, offset, nalLength, (uint8_t *)packet.mutableBytes + start)) {
                    fail(@"Cannot read encoded video frame."); break;
                }
                offset += nalLength;
            }
            if (!stopping) {
                uint32_t recordLength = CFSwapInt32HostToBig((uint32_t)packet.length - 4);
                uint64_t identity[] = { CFSwapInt64HostToBig(capture->id), CFSwapInt64HostToBig(capture->capturedAtUnixMs) };
                memcpy(packet.mutableBytes, &recordLength, sizeof(recordLength));
                memcpy((uint8_t *)packet.mutableBytes + sizeof(recordLength), identity, sizeof(identity));
                if (writeBytes(packet.bytes, packet.length)) emittedFrames++;
            }
            [self releaseEncoderPermit];
        }
    }
}

/** Coordinates are fractions of the latest encoded (upright) frame; HID expects the unrotated display surface. */
- (CGPoint)surfacePointForX:(double)x y:(double)y {
    x = fmin(1, fmax(0, x));
    y = fmin(1, fmax(0, y));
    switch (gestureOrientation) {
        case 2: return CGPointMake(1 - x, 1 - y);
        case 3: return CGPointMake(y, 1 - x);
        case 4: return CGPointMake(1 - y, x);
        default: return CGPointMake(x, y);
    }
}

- (BOOL)sendHID:(IndigoMessage *)message {
    if (!message) { diagnostic(@{@"event": @"input-error", @"message": @"SimulatorKit could not create an input event."}); return NO; }
    dispatch_semaphore_t delivered = dispatch_semaphore_create(0);
    __block NSError *failure = nil;
    ((void(*)(id, SEL, void *, BOOL, dispatch_queue_t, id))objc_msgSend)(hidClient, sel_registerName("sendWithMessage:freeWhenDone:completionQueue:completion:"), message, YES, dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^(NSError *error) {
        failure = error;
        dispatch_semaphore_signal(delivered);
    });
    if (dispatch_semaphore_wait(delivered, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC))) { diagnostic(@{@"event": @"input-error", @"message": @"Timed out delivering simulator input."}); return NO; }
    if (failure) { diagnostic(@{@"event": @"input-error", @"message": failure.localizedDescription ?: @"The simulator rejected an input event."}); return NO; }
    return YES;
}

- (BOOL)sendContactDown:(BOOL)down paired:(BOOL)two {
    CGSize size = CGSizeMake(atomic_load(&surfaceWidth), atomic_load(&surfaceHeight));
    if (!hidClient || !size.width || !size.height) return NO;
    if (touchSocket) {
        TouchSample sample = { .points = {touchPoint, secondPoint}, .contacts = down ? (two ? 2 : 1) : 0 };
        int fd = touchSocket.fileDescriptor;
        if (write(fd, &sample, sizeof(sample)) != sizeof(sample) || !touchReply(fd, 'A')) {
            // EOF also tells the simulator process to release its last contact.
            shutdown(fd, SHUT_RDWR);
            touching = paired = NO;
            fail(@"Simulator touch connection lost. Check the screen before trying again.");
            return NO;
        }
        touching = down;
        paired = down && two;
        return YES;
    }
    CGPoint first = CGPointMake(touchPoint.x * size.width, touchPoint.y * size.height);
    CGPoint second = CGPointMake(secondPoint.x * size.width, secondPoint.y * size.height);
    if (down && !touching) {
        // Preserve the origin through the drag. UIKit can then distinguish
        // side-edge navigation from a regular pan beginning inside the app.
        CGFloat inset = MIN(size.width, size.height) * 0.02;
        touchEdge = two ? 0 : first.x <= inset ? 1 : first.x >= size.width - inset ? 2 : 0;
    }
    // Without a dragged event, SimulatorKit lifts both and starts a new
    // primary contact when the second finger leaves. It only accepts a drag
    // 16 ms after its previous sample. Pace just that transition.
    BOOL leaving = down && touching && paired && !two;
    if (leaving) mach_wait_until(nextDragAt);
    IndigoMessage *message = mouseMessage(&first, two ? &second : NULL, IndigoDigitizerTarget, !down ? 2 : leaving ? 6 : 1, size, touchEdge);
    if (two) nextDragAt = afterMilliseconds(mach_absolute_time(), 16);
    BOOL delivered = [self sendHID:message];
    if (delivered) paired = down && two;
    else if (two) paired = YES;
    // Uncertain downs and failed releases both require cleanup.
    touching = down || (touching && !delivered);
    return delivered;
}

- (BOOL)releaseContact {
    return !touching || [self sendContactDown:NO paired:paired];
}

- (BOOL)touchPhase:(char)phase x:(double)x y:(double)y second:(CGPoint *)second {
    if (phase == 'c') return [self releaseContact];
    if (phase == 'd' ? touching : !touching) return NO;
    uint32_t current = atomic_load(&touchOrientation);
    if (phase == 'd') gestureOrientation = current;
    if (current != gestureOrientation || (phase == 'u' && paired != (second != NULL))) return NO;
    touchPoint = [self surfacePointForX:x y:y];
    if (second) secondPoint = [self surfacePointForX:second->x y:second->y];
    return [self sendContactDown:phase != 'u' paired:second != NULL];
}

- (BOOL)touchPhase:(char)phase x:(double)x y:(double)y {
    return [self touchPhase:phase x:x y:y second:NULL];
}

- (BOOL)pressHome {
    if (!hidClient || touching) return NO;
    // Consumer-control Menu is the simulator's Home button on Face ID and Touch ID devices.
    BOOL down = [self sendHID:hidMessage(IndigoDigitizerTarget, 0x0c, 0x40, 1)];
    usleep(40000);
    return [self sendHID:hidMessage(IndigoDigitizerTarget, 0x0c, 0x40, 2)] && down;
}

- (BOOL)sendKey:(uint32_t)usage down:(BOOL)down {
    // Use keyboard page 7 on the same HID target as Home. On a fresh,
    // headless device the legacy keyboard target acknowledges keys that
    // UIKit never receives until a hardware keyboard has been attached.
    return [self sendHID:hidMessage(IndigoDigitizerTarget, 0x07, usage, down ? 1 : 2)];
}

- (BOOL)pressKey:(uint32_t)usage modifiers:(uint32_t)mask {
    if (!hidClient || touching) return NO;
    // USB keyboard usages E0–E3 are left Control, Shift, Option and Command.
    uint32_t pressed[5];
    int count = 0;
    BOOL success = YES;
    for (int bit = 0; bit < 4 && success; bit++) {
        if (mask & (1u << bit)) {
            pressed[count++] = 0xe0 + bit;
            success = [self sendKey:0xe0 + bit down:YES];
        }
    }
    if (success) {
        pressed[count++] = usage;
        success = [self sendKey:usage down:YES];
    }
    // Always release attempted downs, even if an earlier acknowledgment failed.
    while (count) {
        uint32_t key = pressed[--count];
        if (![self sendKey:key down:NO]) {
            success = NO;
            [self sendKey:key down:NO];
        }
    }
    return success;
}

- (void)checkSettling:(uint64_t)request quietMs:(double)quietMs deadline:(uint64_t)deadline started:(uint64_t)started {
    uint64_t now = mach_absolute_time();
    BOOL quiet = milliseconds(now - MAX(lastDamageAt, started)) >= quietMs;
    if (quiet || now >= deadline) {
        diagnostic(@{@"event": @"settled", @"requestId": @(request), @"quiet": @(quiet)});
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_MSEC), queue, ^{
        if (!stopping) [self checkSettling:request quietMs:quietMs deadline:deadline started:started];
    });
}

- (void)completeInput:(uint64_t)request success:(BOOL)success {
    // An uncertain release keeps cleanup armed. Release before the caller
    // can start another gesture. Stop the channel if even cleanup fails.
    BOOL stuck = !success && ![self releaseContact];
    diagnostic(@{@"event": @"input-complete", @"requestId": @(request), @"success": @(success)});
    if (stuck) fail(@"The simulator did not release the active touch.");
}

// Schedule each hold and inter-tap gap from the previous HID completion.
// Keeping the serial queue free lets a viewer interrupt either immediately.
- (void)tapStep:(uint64_t)request x:(double)x y:(double)y count:(int)count hold:(int64_t)hold {
    pendingTap = nil;
    if (stopping) return;
    BOOL down = !touching;
    BOOL success = [self touchPhase:down ? 'd' : 'u' x:x y:y];
    if (!down) count--;
    if (!success || count == 0) {
        [self completeInput:request success:success];
        return;
    }
    __weak SimulatorStream *weakSelf = self;
    pendingTap = dispatch_block_create(0, ^{
        @autoreleasepool { [weakSelf tapStep:request x:x y:y count:count hold:hold]; }
    });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, down ? hold : 80 * NSEC_PER_MSEC), inputQueue, pendingTap);
}

- (void)cancelTap {
    if (pendingTap) dispatch_block_cancel(pendingTap);
    pendingTap = nil;
}

- (void)command:(const char *)line {
    char phase = 0;
    double x = NAN, y = NAN;
    uint64_t request;
    double quietMs, budgetMs, duration;
    int count;
    uint32_t usage, modifiers;
    CGPoint second;
    if (!strcmp(line, "k")) {
        dispatch_async(queue, ^{ self->forceKeyFrame = YES; [self encodeLatestFrame]; });
    } else if (!strncmp(line, "resize ", 7)) {
        char *end;
        long edge = strtol(line + 7, &end, 10);
        if (*end || edge < 320 || edge > 8192) {
            diagnostic(@{@"event": @"error", @"message": @"Invalid simulator video size."});
            return;
        }
        dispatch_async(queue, ^{
            self->maxDimension = edge;
            self->forceKeyFrame = YES;
            [self encodeLatestFrame];
        });
    } else if (sscanf(line, "s %llu %lf %lf", &request, &quietMs, &budgetMs) == 3 && quietMs > 0 && budgetMs >= quietMs && budgetMs <= 10000) {
        dispatch_async(queue, ^{
            uint64_t started = mach_absolute_time();
            uint64_t deadline = afterMilliseconds(started, budgetMs);
            [self checkSettling:request quietMs:quietMs deadline:deadline started:started];
        });
    } else if (sscanf(line, "tap %llu %lf %lf %d %lf", &request, &x, &y, &count, &duration) == 5 && isfinite(x) && isfinite(y) && x >= 0 && x < 1 && y >= 0 && y < 1 && count >= 1 && count <= 2 && duration >= 0.05 && duration <= 5) {
        if (touching || pendingTap) [self completeInput:request success:NO];
        else [self tapStep:request x:x y:y count:count hold:(int64_t)(duration * NSEC_PER_SEC)];
    } else if (sscanf(line, "key %llu %u %u", &request, &usage, &modifiers) == 3 && usage > 0 && usage < 0xe0 && modifiers <= 15) {
        BOOL success = [self pressKey:usage modifiers:modifiers];
        [self completeInput:request success:success];
    } else if (sscanf(line, "reset %llu", &request) == 1) {
        [self cancelTap];
        BOOL success = [self releaseContact];
        batchFailed = NO;
        [self completeInput:request success:success];
    } else if (sscanf(line, "ack %llu", &request) == 1) {
        // One completion per paced batch. A failed move must not be hidden by
        // an accepted release, or leave the next command with a stuck finger.
        [self completeInput:request success:!batchFailed];
        batchFailed = NO;
    } else if (!strcmp(line, "home")) {
        if (!batchFailed) batchFailed = ![self pressHome];
    } else if (((count = sscanf(line, "t %c %lf %lf %lf %lf", &phase, &x, &y, &second.x, &second.y)) == 3 || count == 5)
               && phase && strchr("dmuc", phase) && isfinite(x) && isfinite(y)
               && (count == 3 || (isfinite(second.x) && isfinite(second.y)))) {
        if (!batchFailed && ![self touchPhase:phase x:x y:y second:count == 5 ? &second : NULL]) {
            // A scripted path can have seconds left before its final ack.
            // Do not hold a failed contact for the rest of the gesture.
            batchFailed = YES;
            if (![self releaseContact]) fail(@"The simulator did not release the active touch.");
        }
    } else {
        batchFailed = YES;
        diagnostic(@{@"event": @"input-error", @"message": @"Unknown simulator input command."});
    }
}

/** Standard input carries display updates, settling and simulator input. */
- (void)readCommands {
    __weak SimulatorStream *weakSelf = self;
    [NSThread detachNewThreadWithBlock:^{
        char line[256];
        while (!stopping && fgets(line, sizeof(line), stdin)) {
            line[strcspn(line, "\r\n")] = 0;
            SimulatorStream *strongSelf = weakSelf;
            if (!strongSelf) return;
            char *command = line;
            dispatch_sync(strongSelf->inputQueue, ^{ @autoreleasepool { if (!stopping) [strongSelf command:command]; } });
        }
        // EOF also occurs when the parent exits while a finger is held.
        stopping = 1;
    }];
}

- (void)stop {
    stopping = 1;
    if (timer) { dispatch_source_cancel(timer); timer = nil; }
    if (screen && registration) ((void(*)(id, SEL, id))objc_msgSend)(screen, sel_registerName("unregisterScreenCallbacksWithUUID:"), registration);
    // A finger left down would stay pressed in the simulator after this client disconnects.
    if (inputQueue) dispatch_sync(inputQueue, ^{
        [self cancelTap];
        [self releaseContact];
        self->touching = NO;
        self->touchSocket = nil;
        self->hidClient = nil;
    });
    if (queue) dispatch_sync(queue, ^{
        if (self->compression) { VTCompressionSessionCompleteFrames(self->compression, kCMTimeInvalid); VTCompressionSessionInvalidate(self->compression); CFRelease(self->compression); self->compression = nil; }
        if (self->latestBuffer) { CVPixelBufferRelease(self->latestBuffer); self->latestBuffer = nil; }
    });
    if (colorSpace) { CGColorSpaceRelease(colorSpace); colorSpace = nil; }
    @synchronized (self) {
        diagnostic(@{@"event": @"stopped", @"frames": @(emittedFrames), @"keyFrames": @(keyFrames), @"encodeLatencyAverageMs": @(submittedFrames ? encodeLatencyTotal / submittedFrames : 0), @"encodeLatencyMaxMs": @(encodeLatencyMax)});
    }
}

@end

static void compressedFrame(void *context, void *sourceContext, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
    SimulatorStream *stream = (__bridge SimulatorStream *)context;
    CapturedFrame *capture = sourceContext;
    [stream finishedFrameSubmittedAt:capture->submitted];
    [stream emitSample:sample status:status capture:capture];
    free(capture);
}


static int convertImage(NSString *input, NSString *output, NSInteger maxEdge) {
  CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:input], NULL);
  if (!source) return 1;
  NSDictionary *options = @{(id)kCGImageSourceCreateThumbnailFromImageAlways:@YES, (id)kCGImageSourceThumbnailMaxPixelSize:@(maxEdge), (id)kCGImageSourceCreateThumbnailWithTransform:@YES};
  CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
  CFRelease(source);
  if (!image) return 1;
  CGImageDestinationRef destination = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:output], CFSTR("public.jpeg"), 1, NULL);
  if (!destination) { CGImageRelease(image); return 1; }
  CGImageDestinationAddImage(destination, image, (__bridge CFDictionaryRef)@{(id)kCGImageDestinationLossyCompressionQuality:@0.65});
  bool success = CGImageDestinationFinalize(destination);
  CFRelease(destination); CGImageRelease(image);
  return success ? 0 : 1;

}

#import "DeviceOps.h"

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc >= 2 && !strcmp(argv[1], "--device-ops")) return deviceOperations(argc, argv);
        if (argc == 5 && !strcmp(argv[1], "--convert-image")) {
            NSInteger maxEdge = [@(argv[4]) integerValue];
            if (maxEdge < 1 || maxEdge > 8192) return 2;
            return convertImage(@(argv[2]), @(argv[3]), maxEdge);
        }
        if (argc < 2) { fprintf(stderr, "Usage: simulator-stream <UDID> [--codec hevc|h264] [--developer-dir <path>] [--max-dimension <pixels>] [--max-fps <rate>]\n"); return 2; }
        NSString *udid = @(argv[1]);
        NSString *developer = developerDirectory();
        NSInteger maximum = 0;
        double fps = 120;
        CMVideoCodecType codecType = kCMVideoCodecType_H264;
        for (int index = 2; index < argc; index++) {
            NSString *argument = @(argv[index]);
            if ([argument isEqualToString:@"--developer-dir"] && index + 1 < argc) developer = @(argv[++index]);
            else if ([argument isEqualToString:@"--codec"] && index + 1 < argc) {
                NSString *name = @(argv[++index]);
                if ([name isEqualToString:@"hevc"]) codecType = kCMVideoCodecType_HEVC;
                else if (![name isEqualToString:@"h264"]) { fail(@"Codec must be hevc or h264."); return 2; }
            }
            else if ([argument isEqualToString:@"--max-dimension"] && index + 1 < argc) { maximum = [@(argv[++index]) integerValue]; if (maximum < 2) { fail(@"Maximum dimension must be at least 2 pixels."); return 2; } }
            else if ([argument isEqualToString:@"--observe-only"]) observeOnly = YES;
            else if ([argument isEqualToString:@"--max-fps"] && index + 1 < argc) { fps = [@(argv[++index]) doubleValue]; if (!(fps >= 1 && fps <= 240)) { fail(@"Maximum frame rate must be between 1 and 240."); return 2; } }
            else { fail([NSString stringWithFormat:@"Unknown or incomplete argument: %@", argument]); return 2; }
        }
        if (!developer.length) { fail(@"Select Xcode or pass --developer-dir before starting a live display."); return 1; }
        signal(SIGINT, stopSignal);
        signal(SIGTERM, stopSignal);
        signal(SIGPIPE, SIG_IGN);
        int outputFlags = fcntl(STDOUT_FILENO, F_GETFL);
        if (outputFlags < 0 || fcntl(STDOUT_FILENO, F_SETFL, outputFlags | O_NONBLOCK) < 0) {
            fail([NSString stringWithFormat:@"Cannot configure simulator video output: %s", strerror(errno)]); return 1;
        }
        SimulatorStream *stream = [SimulatorStream new];
        @try {
            if ([stream startWithUDID:udid developerDirectory:developer maxDimension:maximum maxFPS:fps codecType:codecType]) {
                [stream readCommands];
                while (!stopping) [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
            }
            [stream stop];
        } @catch (NSException *exception) {
            fail([NSString stringWithFormat:@"CoreSimulator live display failed: %@", exception.reason]);
            [stream stop];
        }
        return exitCode;
    }
}
