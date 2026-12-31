// Build this file against each checkout's native/ directory. No device or app required.
// xcrun clang -I native -O2 -fobjc-arc -fblocks scripts/bench-video-quality.m -o /tmp/quality -framework Foundation -framework CoreText -framework CoreImage -framework CoreGraphics -framework CoreMedia -framework CoreVideo -framework VideoToolbox -framework IOSurface -framework ImageIO
// /tmp/quality hevc 1216 scroll   # JSON results on stderr
#define main simulatorStreamMain
#import "SimulatorStream.m"
#undef main
#import <CoreText/CoreText.h>

enum { W = 1206, H = 2622, Header = H / 5, Frames = 60 };

static void require(BOOL ok, const char *message) {
    if (!ok) { fprintf(stderr, "Benchmark failed: %s\n", message); exit(2); }
}

static void checked(OSStatus status, const char *message) {
    if (status) { fprintf(stderr, "Benchmark failed: %s (%d)\n", message, status); exit(2); }
}

static CVPixelBufferRef surface(size_t width, size_t height) {
    NSDictionary *attrs = @{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}, (id)kCVPixelBufferMetalCompatibilityKey: @YES};
    CVPixelBufferRef buffer = NULL;
    checked(CVPixelBufferCreate(NULL, width, height, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)attrs, &buffer), "create surface");
    return buffer;
}

static void label(CGContextRef ctx, NSString *body, CGFloat x, CGFloat y, CGFloat size) {
    CTFontRef font = CTFontCreateWithName(CFSTR("HelveticaNeue"), size, NULL);
    CGColorRef ink = CGColorCreateGenericRGB(.075, .075, .09, 1);
    NSDictionary *attrs = @{(id)kCTFontAttributeName: (__bridge id)font, (id)kCTForegroundColorAttributeName: (__bridge id)ink};
    NSAttributedString *text = [[NSAttributedString alloc] initWithString:body attributes:attrs];
    CTLineRef line = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)text);
    CGContextSetTextPosition(ctx, x, y);
    CTLineDraw(line, ctx);
    CFRelease(line); CGColorRelease(ink); CFRelease(font);
}

// Render once, then move the rows beneath a fixed gradient. An optional local
// screenshot exercises the same motion without building a separate fixture.
static uint32_t *makeSheet(CGColorSpaceRef space, NSString *file) {
    uint32_t *sheet = calloc(W * 2 * H, 4);
    require(sheet != NULL, "allocate sheet");
    CGContextRef ctx = CGBitmapContextCreate(sheet, W, 2 * H, 8, 4 * W, space, kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    require(ctx != NULL, "create bitmap");
    CGContextSetRGBFillColor(ctx, 1, 1, 1, 1);
    CGContextFillRect(ctx, CGRectMake(0, 0, W, 2 * H));
    if (file) {
        CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:file], NULL);
        require(source != NULL, "open image");
        CGImageRef image = CGImageSourceCreateImageAtIndex(source, 0, NULL);
        require(image && CGImageGetWidth(image) == W && CGImageGetHeight(image) == H, "expected 1206x2622 image");
        for (int k = 0; k < 2; k++) CGContextDrawImage(ctx, CGRectMake(0, k * H, W, H), image);
        CGImageRelease(image); CFRelease(source);
    } else {
        for (int k = 0; k < 32; k++) {
            int y = 2 * H - Header - 78 - k * 144;
            CGContextSetRGBFillColor(ctx, .84, .84, .86, 1);
            CGContextFillRect(ctx, CGRectMake(138, y - 65, 1040, 2));
            CGContextSetRGBFillColor(ctx, .21 + .15 * (k % 3), .52, .82, 1);
            CGContextFillEllipseInRect(ctx, CGRectMake(24, y - 48, 94, 94));
            label(ctx, [NSString stringWithFormat:@"Appointments in spring   ·   No. %02d", k + 1], 154, y + 7, 49);
            label(ctx, [NSString stringWithFormat:@"%02d:%02d    Room %d   •   Check availability", k % 24, 59 - k, 310 + k], 154, y - 42, 35);
            label(ctx, @"⌘", 1100, y - 25, 52);
        }
    }
    CGContextRelease(ctx);
    if (!file) for (int y = 0; y < Header; y++) for (int x = 0; x < W; x++)
        sheet[y * W + x] = 0xff000000 | ((40 + x * 160 / W) << 16) | ((80 + y * 100 / Header) << 8) | (245 - x * 65 / W);
    return sheet;
}

static uint8_t *lock(CVPixelBufferRef p, size_t w, size_t h, CVPixelBufferLockFlags flags) {
    require(p && CVPixelBufferGetWidth(p) == w && CVPixelBufferGetHeight(p) == h &&
            CVPixelBufferGetPixelFormatType(p) == kCVPixelFormatType_32BGRA, "invalid pixel format or dimensions");
    checked(CVPixelBufferLockBaseAddress(p, flags), "lock");
    size_t stride = CVPixelBufferGetBytesPerRow(p);
    uint8_t *pixels = CVPixelBufferGetBaseAddress(p);
    require(pixels && stride >= 4 * w && CVPixelBufferGetDataSize(p) >= stride * h, "invalid buffer size");
    return pixels;
}

static void paint(CVPixelBufferRef p, const uint32_t *sheet, int offset) {
    uint8_t *base = lock(p, W, H, 0);
    for (int y = 0; y < H; y++)
        memcpy(base + y * CVPixelBufferGetBytesPerRow(p), sheet + (y + (y >= Header ? offset : 0)) * W, 4 * W);
    checked(CVPixelBufferUnlockBaseAddress(p, 0), "unlock input");
}

typedef struct { uint64_t pixels, squared, over16; } Score;

static id psnr(Score score) {
    require(score.pixels > 0, "empty quality sample");
    if (!score.squared) return @"lossless";
    return @(10 * log10((255.0 * 256) * (255.0 * 256) * score.pixels / score.squared));
}

static void compare(CVPixelBufferRef ref, CVPixelBufferRef got, size_t w, size_t h, Score *overall, Score *header, Score *body) {
    uint8_t *a = lock(ref, w, h, kCVPixelBufferLock_ReadOnly), *b = lock(got, w, h, kCVPixelBufferLock_ReadOnly);
    for (size_t y = 0; y < h; y++) {
        uint8_t *p = a + y * CVPixelBufferGetBytesPerRow(ref), *q = b + y * CVPixelBufferGetBytesPerRow(got);
        for (size_t x = 0; x < w; x++, p += 4, q += 4) {
            // Rec. 601 luma at 1/256 precision. Exclude the header boundary and row icons from the detail bands.
            int d = abs(29 * (p[0] - q[0]) + 150 * (p[1] - q[1]) + 77 * (p[2] - q[2]));
            uint64_t squared = (uint64_t)d * d;
            overall->pixels++; overall->squared += squared; overall->over16 += d > 16 * 256;
            if (header && y < h / 5 - 3) { header->pixels++; header->squared += squared; }
            if (body && y > h / 5 + 3 && x > w / 8 && x < w * 7 / 8) { body->pixels++; body->squared += squared; }
        }
    }
    checked(CVPixelBufferUnlockBaseAddress(ref, kCVPixelBufferLock_ReadOnly), "unlock reference");
    checked(CVPixelBufferUnlockBaseAddress(got, kCVPixelBufferLock_ReadOnly), "unlock decode");
}

@interface QualityBench : SimulatorStream {
    dispatch_semaphore_t ready;
    uint64_t finished;
    CMSampleBufferRef samples[Frames];
}
@end

@implementation QualityBench
- (void)emitSample:(CMSampleBufferRef)sample status:(OSStatus)status capture:(CapturedFrame *)frame {
    checked(status, "encode");
    require(sample && frame->id > 0 && frame->id <= Frames && !samples[frame->id - 1], "missing or duplicate sample");
    samples[frame->id - 1] = (CMSampleBufferRef)CFRetain(sample);
    [super emitSample:sample status:status capture:frame];
    finished = mach_absolute_time();
    dispatch_semaphore_signal(ready);
}

- (void)run:(CMVideoCodecType)format edge:(int)edge step:(int)step file:(NSString *)file {
    queue = dispatch_queue_create("quality", DISPATCH_QUEUE_SERIAL);
    encoderPermit = dispatch_semaphore_create(2);
    ready = dispatch_semaphore_create(0);
    codecType = format; maxDimension = edge; maxFPS = 120; orientation = 1; attached = YES;
    colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    imageContext = [CIContext contextWithOptions:@{kCIContextCacheIntermediates: @NO}];
    require(colorSpace && imageContext, "create image context");
    uint32_t *sheet = makeSheet(colorSpace, file);
    latestBuffer = surface(W, H);
    uint64_t start = 0, bytes = 0;
    NSMutableArray<NSNumber *> *times = NSMutableArray.new;
    for (int i = 0; i < Frames; i++) @autoreleasepool {
        paint(latestBuffer, sheet, i * step % H);
        if (i) mach_wait_until(afterMilliseconds(start, 1000. / 60));
        start = mach_absolute_time();
        dispatch_sync(queue, ^{ [self receiveFrame]; });
        require(!dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)), "encoder timeout");
        require(!stopping && emittedFrames == (uint64_t)i + 1 && samples[i], "incomplete stream");
        bytes += CMSampleBufferGetTotalSampleSize(samples[i]);
        if (i) [times addObject:@(milliseconds(finished - start))];
    }
    // Decode in submission order outside the timed path. Render the same crop
    // to uncompressed sRGB at the exact display size for the reference.
    VTDecompressionSessionRef decoder = NULL;
    NSDictionary *attrs = @{(id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA), (id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
    checked(VTDecompressionSessionCreate(NULL, CMSampleBufferGetFormatDescription(samples[0]), NULL, (__bridge CFDictionaryRef)attrs, NULL, &decoder), "create decoder");
    CVPixelBufferRef ref = surface(encodedWidth, encodedHeight);
    Score first = {0}, rest = {0}, header = {0}, body = {0};
    for (int i = 0; i < Frames; i++) @autoreleasepool {
        __block CVPixelBufferRef decoded = NULL;
        __block OSStatus result = -1;
        checked(VTDecompressionSessionDecodeFrameWithOutputHandler(decoder, samples[i], 0, NULL, ^(OSStatus s, VTDecodeInfoFlags flags, CVImageBufferRef image, CMTime t, CMTime duration) {
            result = s;
            if (image) decoded = CVPixelBufferRetain(image);
        }), "decode");
        checked(VTDecompressionSessionWaitForAsynchronousFrames(decoder), "wait for decode");
        checked(result, "decode callback");
        paint(latestBuffer, sheet, i * step % H);
        CIImage *source = [CIImage imageWithCVPixelBuffer:latestBuffer];
        CIImage *resized = [source imageByApplyingTransform:CGAffineTransformMakeScale((CGFloat)encodedWidth / W, (CGFloat)encodedHeight / H)];
        [imageContext render:resized toCVPixelBuffer:ref bounds:CGRectMake(0, 0, encodedWidth, encodedHeight) colorSpace:colorSpace];
        compare(ref, decoded, encodedWidth, encodedHeight, i ? &rest : &first, i ? &header : NULL, i ? &body : NULL);
        CVPixelBufferRelease(decoded); CFRelease(samples[i]);
    }
    VTDecompressionSessionInvalidate(decoder); CFRelease(decoder); CVPixelBufferRelease(ref); free(sheet);
    [times sortUsingSelector:@selector(compare:)];
    diagnostic(@{@"event": @"quality", @"frames": @(Frames), @"sampleBytes": @(bytes), @"firstDb": psnr(first),
                 @"remainingDb": psnr(rest), @"headerDb": psnr(header), @"bodyDb": psnr(body),
                 @"remainingOver16Pct": @(100. * rest.over16 / rest.pixels), @"p50Ms": times[times.count / 2],
                 @"p95Ms": times[(NSUInteger)ceil(.95 * times.count) - 1]});
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        require(argc == 4 || argc == 5, "usage: quality hevc|h264 edge still|scroll|jump [image]");
        BOOL hevc = !strcmp(argv[1], "hevc");
        require(hevc || !strcmp(argv[1], "h264"), "unknown codec");
        char *end;
        long edge = strtol(argv[2], &end, 10);
        require(!*end && edge >= 320 && edge <= H, "edge must be 320..2622");
        NSNumber *step = @{@"still": @0, @"scroll": @22, @"jump": @503}[@(argv[3])];
        require(step != nil, "unknown motion");
        require(freopen("/dev/null", "wb", stdout) != NULL, "redirect binary output");
        QualityBench *probe = [QualityBench new];
        [probe run:hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264 edge:(int)edge step:step.intValue file:argc == 5 ? @(argv[4]) : nil];
        [probe stop];
        return exitCode;
    }
}
