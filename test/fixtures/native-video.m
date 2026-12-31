// Exercise the real encoder-output path without connecting to CoreSimulator.
#define main simulatorStreamMain
#import "../../native/SimulatorStream.m"
#undef main

@interface SimulatorStreamFixture : SimulatorStream
- (dispatch_queue_t)fixtureQueue;
- (OSType)poolFormatWithWidth:(size_t)width height:(size_t)height orientation:(uint32_t)value hevc:(BOOL)hevc;
@end
@implementation SimulatorStreamFixture
- (dispatch_queue_t)fixtureQueue { return queue; }
- (OSType)poolFormatWithWidth:(size_t)width height:(size_t)height orientation:(uint32_t)value hevc:(BOOL)hevc {
    if (!latestBuffer) {
        if (CVPixelBufferCreate(NULL, 64, 128, kCVPixelFormatType_32BGRA, NULL, &latestBuffer)) return 0;
        colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    }
    orientation = value;
    codecType = hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264;
    if (![self configureEncoderWithWidth:width height:height]) return 0;
    CVPixelBufferRef buffer = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(NULL, VTCompressionSessionGetPixelBufferPool(compression), &buffer)) return 0;
    OSType format = CVPixelBufferGetPixelFormatType(buffer);
    CVPixelBufferRelease(buffer);
    return format;
}
- (instancetype)init {
    if ((self = [super init])) {
        encoderPermit = dispatch_semaphore_create(0);
        queue = dispatch_queue_create("settling-fixture", DISPATCH_QUEUE_SERIAL);
        encodedWidth = sourceWidth = 1320;
        encodedHeight = sourceHeight = 2868;
        encodedOrientation = 1;
    }
    return self;
}
@end

// A synthetic portrait surface feeds the regular encoder. Advance only after
// the preceding frame has gone through the real VideoToolbox output callback.
@interface CaptureFixture : SimulatorStream {
    dispatch_semaphore_t emitted;
}
@end
@implementation CaptureFixture
- (void)emitSample:(CMSampleBufferRef)sample status:(OSStatus)status capture:(CapturedFrame *)capture {
    [super emitSample:sample status:status capture:capture];
    dispatch_semaphore_signal(emitted);
}
- (BOOL)nextFrame {
    return dispatch_semaphore_wait(emitted, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0 && !stopping;
}
- (BOOL)prepareWithCodec:(CMVideoCodecType)type {
    queue = dispatch_queue_create("resize-fixture", DISPATCH_QUEUE_SERIAL);
    encoderPermit = dispatch_semaphore_create(2);
    emitted = dispatch_semaphore_create(0);
    if (CVPixelBufferCreate(NULL, 320, 640, kCVPixelFormatType_32BGRA, NULL, &latestBuffer)) return NO;
    if (CVPixelBufferLockBaseAddress(latestBuffer, 0)) return NO;
    void *pixels = CVPixelBufferGetBaseAddress(latestBuffer);
    size_t bytes = CVPixelBufferGetDataSize(latestBuffer);
    if (pixels) memset(pixels, 0, bytes);
    if (CVPixelBufferUnlockBaseAddress(latestBuffer, 0) || !pixels || !bytes) return NO;
    imageContext = [CIContext contextWithOptions:nil];
    colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    codecType = type;
    maxFPS = 120;
    orientation = 1;
    attached = YES;
    return YES;
}
- (BOOL)runDeadlineWithNewerFrame:(BOOL)newer {
    if (![self prepareWithCodec:kCMVideoCodecType_H264]) return NO;
    __block BOOL drained = NO;
    dispatch_sync(queue, ^{
        // Move the prior submission across the deadline on this serial queue.
        // The timer cannot run until we have exercised the chosen callback order.
        self->maxFPS = 1;
        self->lastEncodedAt = CFAbsoluteTimeGetCurrent();
        [self receiveFrame];
        self->lastEncodedAt = 0;
        if (newer) {
            [self receiveFrame];
            self->lastEncodedAt = 0;
        }
        [self frameDeadlineReached];
        drained = self->compression && VTCompressionSessionCompleteFrames(self->compression, kCMTimeInvalid) == noErr;
    });
    return drained;
}
- (BOOL)runWithCodec:(CMVideoCodecType)type {
    if (![self prepareWithCodec:type]) return NO;
    dispatch_async(queue, ^{ [self receiveFrame]; });
    if (![self nextFrame]) return NO;
    [self command:"resize 320"];
    if (![self nextFrame]) return NO;
    dispatch_async(queue, ^{ self->orientation = 3; [self receiveFrame]; });
    if (![self nextFrame]) return NO;
    [self command:"resize 8192"];
    if (![self nextFrame]) return NO;
    [self command:"resize 1024"]; // Same encoded dimensions, still needs a keyframe.
    return [self nextFrame];
}
@end

static CGPoint sentContact, sentSecond;
static BOOL sentPair;
static NSUInteger lastPhase;
static NSMutableIndexSet *pressedKeys;

static IndigoMessage *fixtureHID(uint32_t target, uint32_t page, uint32_t usage, uint32_t operation) {
    if (page == 7) {
        if (operation == 1) [pressedKeys addIndex:usage];
        else [pressedKeys removeIndex:usage];
    }
    return calloc(1, 1);
}

static IndigoMessage *fixtureMouse(CGPoint *location, CGPoint *windowLocation, uint32_t target, NSUInteger eventType, CGSize displaySize, NSUInteger edge) {
    sentPair = windowLocation != NULL;
    sentContact = *location;
    if (sentPair) sentSecond = *windowLocation;
    lastPhase = eventType;
    return calloc(1, 1);
}

@interface TouchReleaseFixture : SimulatorStream
@property(nonatomic) NSArray<NSNumber *> *deliveries;
@property(nonatomic) NSUInteger attempts;
@property(nonatomic, strong) dispatch_semaphore_t completed;
- (BOOL)hasTouch;
- (dispatch_queue_t)fixtureQueue;
- (BOOL)awaitTap:(const char *)line;
- (void)setOrientation:(uint32_t)value;
- (void)useTouchSocket:(int)fd;
@end
@implementation TouchReleaseFixture
- (instancetype)init {
    if ((self = [super init])) {
        hidClient = [NSObject new];
        mouseMessage = fixtureMouse;
        hidMessage = fixtureHID;
        inputQueue = dispatch_queue_create("touch-fixture", DISPATCH_QUEUE_SERIAL);
        atomic_store(&surfaceWidth, 440);
        atomic_store(&surfaceHeight, 956);
    }
    return self;
}
- (BOOL)sendHID:(IndigoMessage *)message {
    free(message);
    NSUInteger index = self.attempts++;
    return index < self.deliveries.count && self.deliveries[index].boolValue;
}
- (BOOL)hasTouch { return touching; }
- (dispatch_queue_t)fixtureQueue { return inputQueue; }
- (void)completeInput:(uint64_t)request success:(BOOL)success {
    [super completeInput:request success:success];
    if (self.completed) dispatch_semaphore_signal(self.completed);
}
- (BOOL)awaitTap:(const char *)line {
    self.completed = dispatch_semaphore_create(0);
    dispatch_sync(inputQueue, ^{ [self command:line]; });
    return dispatch_semaphore_wait(self.completed, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0;
}
- (void)setOrientation:(uint32_t)value { atomic_store(&touchOrientation, value); }
- (void)useTouchSocket:(int)fd { touchSocket = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES]; }
@end

static CMSampleBufferRef makeSample(int headerLength, uint8_t marker, size_t payloadLength, BOOL notSync, BOOL truncated, BOOL hevc) {
    // SPS and PPS from the checked-in simulator-video validation sample.
    const uint8_t sps[] = { 39, 66, 0, 50, 171, 64, 41, 128, 180, 242, 206, 128 };
    const uint8_t pps[] = { 40, 206, 60, 128 };
    const uint8_t *parameters[] = { sps, pps };
    const size_t sizes[] = { sizeof(sps), sizeof(pps) };
    CMFormatDescriptionRef format = nil;
    if (hevc) {
        // Real VideoToolbox Main-profile parameters from the HEVC relay sample.
        const uint8_t vps[] = { 64, 1, 12, 1, 255, 255, 1, 96, 0, 0, 3, 0, 176, 0, 0, 3, 0, 0, 3, 0, 150, 23, 2, 64 };
        const uint8_t hevcSps[] = { 66, 1, 1, 1, 96, 0, 0, 3, 0, 176, 0, 0, 3, 0, 0, 3, 0, 150, 160, 2, 96, 128, 10, 65, 205, 88, 129, 123, 145, 100, 82, 255, 203, 159, 196, 254, 136 };
        const uint8_t hevcPps[] = { 68, 1, 192, 114, 244, 83, 100 };
        const uint8_t *hevcParameters[] = { vps, hevcSps, hevcPps };
        const size_t hevcSizes[] = { sizeof(vps), sizeof(hevcSps), sizeof(hevcPps) };
        if (CMVideoFormatDescriptionCreateFromHEVCParameterSets(kCFAllocatorDefault, 3, hevcParameters, hevcSizes, headerLength, nil, &format)) abort();
    } else if (CMVideoFormatDescriptionCreateFromH264ParameterSets(kCFAllocatorDefault, 2, parameters, sizes, headerLength, &format)) abort();
    NSMutableData *data = [NSMutableData dataWithLength:headerLength + payloadLength + (truncated ? 1 : 0)];
    uint8_t *bytes = data.mutableBytes;
    for (int index = 0; index < headerLength; index++) bytes[headerLength - index - 1] = (payloadLength >> (8 * index)) & 0xff;
    memset(bytes + headerLength, marker, payloadLength);
    bytes[headerLength] = hevc ? (notSync ? 0x02 : 0x26) : (notSync ? 0x41 : 0x65);
    if (hevc) bytes[headerLength + 1] = 1;
    CMBlockBufferRef block = nil;
    if (CMBlockBufferCreateWithMemoryBlock(kCFAllocatorDefault, nil, data.length, kCFAllocatorDefault, nil, 0, data.length, 0, &block)) abort();
    if (CMBlockBufferReplaceDataBytes(data.bytes, block, 0, data.length)) abort();
    CMSampleTimingInfo timing = { CMTimeMake(1, 30), kCMTimeZero, kCMTimeInvalid };
    size_t length = data.length;
    CMSampleBufferRef sample = nil;
    if (CMSampleBufferCreateReady(kCFAllocatorDefault, block, format, 1, 1, &timing, 1, &length, &sample)) abort();
    CFMutableDictionaryRef attachment = (CFMutableDictionaryRef)CFArrayGetValueAtIndex(CMSampleBufferGetSampleAttachmentsArray(sample, YES), 0);
    CFDictionarySetValue(attachment, kCMSampleAttachmentKey_NotSync, notSync ? kCFBooleanTrue : kCFBooleanFalse);
    CFRelease(block);
    CFRelease(format);
    return sample;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 3) return 2;
        signal(SIGPIPE, SIG_IGN);
        fcntl(STDOUT_FILENO, F_SETFL, fcntl(STDOUT_FILENO, F_GETFL) | O_NONBLOCK);
        SimulatorStreamFixture *stream = [SimulatorStreamFixture new];
        NSString *mode = @(argv[1]);
        int headerLength = atoi(argv[2]);
        if ([mode hasPrefix:@"deadline"] || [mode isEqualToString:@"resize-h264"] || [mode isEqualToString:@"resize-hevc"]) {
            CaptureFixture *fixture = [CaptureFixture new];
            BOOL success = [mode hasPrefix:@"deadline"] ? [fixture runDeadlineWithNewerFrame:[mode hasSuffix:@"overtaken"]]
                : [fixture runWithCodec:[mode hasSuffix:@"hevc"] ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264];
            [fixture stop];
            return success ? exitCode : 1;
        }
        if ([mode isEqualToString:@"image-conversion"]) {
            NSString *input = [NSTemporaryDirectory() stringByAppendingPathComponent:[[NSUUID UUID].UUIDString stringByAppendingString:@".png"]];
            NSString *output = [input stringByAppendingString:@".jpg"];
            CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            CGContextRef context = CGBitmapContextCreate(NULL, 1024, 512, 8, 0, space, kCGImageAlphaPremultipliedLast);
            CGContextSetRGBFillColor(context, 1, 0, 0, 1);
            CGContextFillRect(context, CGRectMake(0, 0, 1024, 512));
            CGImageRef image = CGBitmapContextCreateImage(context);
            CGImageDestinationRef source = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:input], CFSTR("public.png"), 1, NULL);
            CGImageDestinationAddImage(source, image, NULL);
            if (!CGImageDestinationFinalize(source)) return 1;
            CFRelease(source); CGImageRelease(image); CGContextRelease(context); CGColorSpaceRelease(space);
            int result = convertImage(input, output, 128);
            CGImageSourceRef converted = CGImageSourceCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:output], NULL);
            CGImageRef decoded = converted ? CGImageSourceCreateImageAtIndex(converted, 0, NULL) : NULL;
            if (result || !decoded || CGImageGetWidth(decoded) != 128 || CGImageGetHeight(decoded) != 64) return 1;
            CGImageRelease(decoded); CFRelease(converted);
            if (convertImage(@"/does-not-exist", output, 128) == 0) return 1;
            [[NSFileManager defaultManager] removeItemAtPath:input error:NULL];
            [[NSFileManager defaultManager] removeItemAtPath:output error:NULL];
            return 0;
        }
        if ([mode isEqualToString:@"encoder-pool"]) {
            if ([stream poolFormatWithWidth:64 height:128 orientation:1 hevc:YES] != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) return 1;
            if ([stream poolFormatWithWidth:32 height:64 orientation:1 hevc:YES] != kCVPixelFormatType_32BGRA) return 1;
            if ([stream poolFormatWithWidth:128 height:64 orientation:3 hevc:YES] != kCVPixelFormatType_32BGRA) return 1;
            if ([stream poolFormatWithWidth:64 height:128 orientation:1 hevc:NO] != kCVPixelFormatType_32BGRA) return 1;
            [stream stop];

            return 0;
        }
        if ([mode isEqualToString:@"shortcut-release"]) {
            TouchReleaseFixture *input = [TouchReleaseFixture new];
            pressedKeys = NSMutableIndexSet.indexSet;
            // A failed key-down acknowledgment can still mean the key arrived.
            input.deliveries = @[@YES, @YES, @NO, @YES, @YES, @YES, @YES, @YES];
            [input command:"key 1 29 10"];
            if (pressedKeys.count) return 1;
            [input command:"key 2 42 0"];
            if (pressedKeys.count) return 2;
            [input stop];
            return 0;
        }
        if ([mode isEqualToString:@"interrupt-tap"]) {
            TouchReleaseFixture *touch = [TouchReleaseFixture new];
            touch.deliveries = @[@YES, @YES, @YES, @YES, @YES, @YES];
            __block BOOL started;
            dispatch_sync(touch.fixtureQueue, ^{
                [touch command:"tap 1 0.25 0.5 2 0.05"];
                started = touch.hasTouch;
                [touch command:"reset 2"];
            });
            if (!started || touch.hasTouch) return 1;
            // The canceled tap's pending release must not lift the next hold.
            if (![touch awaitTap:"tap 3 0.75 0.5 2 0.1"]) return 2;
            if (touch.hasTouch || touch.attempts != 6 || sentContact.x != 330) return 3;
            [touch stop];
            return 0;
        }
        if ([mode isEqualToString:@"lost-touch-reply"]) {
            int sockets[2];
            if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets)) return 1;
            TouchReleaseFixture *touch = [TouchReleaseFixture new];
            [touch useTouchSocket:sockets[0]];
            [touch setOrientation:3];
            // The guest accepts a rotated pair, then disconnects after receiving a move.
            if (write(sockets[1], "A", 1) != 1) return 2;
            [touch command:"t d 0.25 0.25 0.75 0.75"];
            [touch command:"ack 1"];
            TouchSample sample;
            if (!touch.hasTouch || read(sockets[1], &sample, sizeof(sample)) != sizeof(sample) || sample.contacts != 2 ||
                !CGPointEqualToPoint(sample.points[0], CGPointMake(.25, .75)) ||
                !CGPointEqualToPoint(sample.points[1], CGPointMake(.75, .25))) return 3;
            if (shutdown(sockets[1], SHUT_WR)) return 4;
            [touch command:"t m 0.25 0.5 0.75 0.5"];
            [touch command:"ack 2"];
            if (!stopping || touch.hasTouch || touch.attempts) return 5;
            [touch stop];
            TouchSample received[2];
            if (recv(sockets[1], received, sizeof(received), MSG_DONTWAIT) != sizeof(sample)) return 6;
            close(sockets[1]);
            return 0;
        }
        if ([mode isEqualToString:@"paired-touch"] || [mode isEqualToString:@"rejected-move"]) {
            TouchReleaseFixture *touch = [TouchReleaseFixture new];
            touch.deliveries = @[@YES, @YES, @NO, @YES, @YES, @YES];
            [touch setOrientation:3];
            [touch command:"t d 0.25 0.25 0.75 0.75"];
            if (!touch.hasTouch || !sentPair || lastPhase != 1) return 6;
            if (!CGPointEqualToPoint(sentContact, CGPointMake(110, 717)) || !CGPointEqualToPoint(sentSecond, CGPointMake(330, 239))) return 7;
            [touch command:"t m 0.25 0.5 0.75 0.5"];
            [touch command:"ack 1"];
            [touch command:[mode isEqualToString:@"rejected-move"] ? "t m 0.25 0.5 0.75 0.5" : "t u 0.25 0.5 0.75 0.5"];
            if (touch.hasTouch) return 8;
            [touch command:"ack 2"];
            if (touch.hasTouch || lastPhase != 2 || !sentPair || touch.attempts != 4) return 9;
            [touch command:"t d 0.75 0.25"];
            [touch command:"reset 3"];
            if (touch.hasTouch || lastPhase != 2 || sentPair || touch.attempts != 6) return 10;
            [touch stop];
            return 0;
        }
        if ([mode hasPrefix:@"touch-"]) {
            TouchReleaseFixture *touch = [TouchReleaseFixture new];
            BOOL releaseFails = [mode isEqualToString:@"touch-release-failed"];
            BOOL downFails = [mode isEqualToString:@"touch-down-uncertain"];
            touch.deliveries = @[@(!downFails), @(!releaseFails), @YES];
            if (![touch awaitTap:"tap 17 0.25 0.5 1 0.05"]) return 1;
            if (touch.attempts != (releaseFails ? 3 : 2) || touch.hasTouch) return 3;
            [touch stop];
            if (touch.hasTouch || touch.attempts != (releaseFails ? 3 : 2)) return 5;
        } else if ([mode hasPrefix:@"settle-"]) {
            dispatch_sync([stream fixtureQueue], ^{
                uint64_t started = mach_absolute_time();
                mach_timebase_info_data_t base;
                mach_timebase_info(&base);
                uint64_t deadline = started + (uint64_t)(300 * 1e6 * base.denom / base.numer);
                [stream checkSettling:17 quietMs:150 deadline:deadline started:started];
                if ([mode isEqualToString:@"settle-animated"]) for (int index = 1; index <= 7; index++) {
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, index * 50 * NSEC_PER_MSEC), [stream fixtureQueue], ^{ [stream receiveFrame]; });
                }
            });
            [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.45]];
        } else if ([mode isEqualToString:@"concurrent"]) {
            dispatch_group_t group = dispatch_group_create();
            for (uint8_t marker = 0x55; marker <= 0x56; marker++) {
                dispatch_group_async(group, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                    CMSampleBufferRef sample = makeSample(headerLength, marker, 128 * 1024, YES, NO, NO);
                    for (int index = 0; index < 12; index++) [stream emitSample:sample status:noErr capture:&(CapturedFrame){ .id = 42, .capturedAtUnixMs = 123456789 }];
                    CFRelease(sample);
                });
            }
            dispatch_group_wait(group, DISPATCH_TIME_FOREVER);
        } else {
            CMSampleBufferRef sample = makeSample(headerLength, 0x55, 5, ![mode hasSuffix:@"key"], [mode hasSuffix:@"truncated"], [mode hasPrefix:@"hevc"]);
            [stream emitSample:sample status:noErr capture:&(CapturedFrame){ .id = 42, .capturedAtUnixMs = 123456789 }];
            CFRelease(sample);
        }
        return exitCode;
    }
}
