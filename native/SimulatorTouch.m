// Runs inside the selected iOS simulator. CoreDevice already owns a touchscreen
// per display. SimulatorKit's legacy virtual service can be removed by iOS as
// soon as it attaches, even while the host continues to acknowledge every send.
#import <Foundation/Foundation.h>
#import <mach/mach_time.h>
#import <signal.h>
#import <sys/socket.h>
#import <unistd.h>
#import "TouchSample.h"

// The simulator SDK exports these IOKit functions without shipping their headers.
extern CFTypeRef IOHIDEventSystemClientCreate(CFAllocatorRef);
extern CFArrayRef IOHIDEventSystemClientCopyServices(CFTypeRef);
extern CFTypeRef IOHIDServiceClientGetRegistryID(CFTypeRef);
extern CFTypeRef IOHIDServiceClientCopyProperty(CFTypeRef, CFStringRef);
extern CFTypeRef IOHIDEventCreateDigitizerEvent(CFAllocatorRef, uint64_t, uint32_t, uint32_t, uint32_t,
    uint32_t, uint32_t, double, double, double, double, double, Boolean, Boolean, uint32_t);
extern CFTypeRef IOHIDEventCreateDigitizerFingerEvent(CFAllocatorRef, uint64_t, uint32_t, uint32_t,
    uint32_t, double, double, double, double, double, Boolean, Boolean, uint32_t);
extern void IOHIDEventSetIntegerValue(CFTypeRef, uint32_t, CFIndex);
extern void IOHIDEventSetSenderID(CFTypeRef, uint64_t);
extern void IOHIDEventAppendEvent(CFTypeRef, CFTypeRef, uint32_t);
extern void IOHIDEventSystemClientDispatchEvent(CFTypeRef, CFTypeRef);

static uint64_t touchscreen(CFTypeRef client, NSString *display) {
    NSString *target = [NSString stringWithFormat:@"CoreDevice touchscreen(%@)", display];
    NSArray *services = CFBridgingRelease(IOHIDEventSystemClientCopyServices(client));
    for (id service in services) {
        CFTypeRef ref = (__bridge CFTypeRef)service;
        id product = CFBridgingRelease(IOHIDServiceClientCopyProperty(ref, CFSTR("Product")));
        if (![target isEqual:product]) continue;
        id number = (__bridge id)IOHIDServiceClientGetRegistryID(ref);
        if ([number isKindOfClass:NSNumber.class]) return [number unsignedLongLongValue];
    }
    return 0;
}

enum { Hand = 3, Range = 1, Touch = 2, Position = 4, DisplayIntegrated = 0xb0019 };

static BOOL dispatchTouch(CFTypeRef client, uint64_t sender, TouchSample previous, TouchSample next) {
    uint64_t time = mach_absolute_time();
    uint32_t mask = previous.contacts != next.contacts ? Range | Touch : 0;
    if (previous.contacts && next.contacts) mask |= Position;
    CFTypeRef hand = IOHIDEventCreateDigitizerEvent(NULL, time, Hand, 0, 0, mask, 0,
        0, 0, 0, 0, 0, next.contacts != 0, next.contacts != 0, 0);
    if (!hand) return NO;
    IOHIDEventSetSenderID(hand, sender);
    IOHIDEventSetIntegerValue(hand, DisplayIntegrated, 1);
    for (uint32_t i = 0; i < MAX(previous.contacts, next.contacts); i++) {
        BOOL active = i < next.contacts;
        // A departing second finger lifts at its last point. The remaining
        // finger keeps its identity throughout a one-to-two-to-one gesture.
        CGPoint point = !active && next.contacts ? previous.points[i] : next.points[i];
        uint32_t change = active == (i < previous.contacts) ? Position : Range | Touch;
        CFTypeRef finger = IOHIDEventCreateDigitizerFingerEvent(NULL, time, i + 1, i + 2, change,
            point.x, point.y, 0, 0, 0, active, active, 0);
        if (!finger) { CFRelease(hand); return NO; }
        IOHIDEventAppendEvent(hand, finger, 0);
        CFRelease(finger);
    }
    IOHIDEventSystemClientDispatchEvent(client, hand);
    CFRelease(hand);
    return YES;
}

static int serve(CFTypeRef client, NSString *display) {
    uint64_t sender = touchscreen(client, display);
    if (!sender || write(STDOUT_FILENO, "R", 1) != 1) return 1;
    TouchSample previous = {0}, next;
    int result = 0;
    for (;;) @autoreleasepool {
        ssize_t bytes = recv(STDIN_FILENO, &next, sizeof(next), MSG_WAITALL);
        if (!bytes) break;
        if (bytes != sizeof(next) || next.contacts > 2 || (!previous.contacts && !next.contacts)) { result = 1; break; }
        // A display can reconnect with a new service. Never switch it mid-gesture.
        if (!previous.contacts) {
            sender = touchscreen(client, display);
            if (!sender) { result = 1; break; }
        }
        if (!dispatchTouch(client, sender, previous, next)) { result = 1; break; }
        previous = next;
        if (write(STDOUT_FILENO, "A", 1) != 1) { result = 1; break; }
    }
    // Also release if the host dies between down and up.
    if (previous.contacts) {
        next = previous;
        next.contacts = 0;
        if (!dispatchTouch(client, sender, previous, next)) return 1;
    }
    return result;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 2 || ![[NSUUID alloc] initWithUUIDString:@(argv[1])]) return 2;
        signal(SIGPIPE, SIG_IGN);
        CFTypeRef client = IOHIDEventSystemClientCreate(NULL);
        if (!client) return 1;
        int result = serve(client, @(argv[1]));
        CFRelease(client);
        return result;
    }
}
