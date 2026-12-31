// One-off, simulator-specific commands. Keep AppKit out of the live video process.
#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

static int deviceResult(NSDictionary *response) {
    NSData *json = [NSJSONSerialization dataWithJSONObject:response options:0 error:nil];
    return json.length && fwrite(json.bytes, 1, json.length, stdout) == json.length ? 0 : 1;
}

static int chooseSimulatorApp(NSString *deviceName) {
    // Present an actual Mac chooser. Neither the web viewer nor an MCP caller
    // can supply a path, inspect the directory or receive the path selected.
    if (![[NSBundle bundleWithPath:@"/System/Library/Frameworks/AppKit.framework"] load]) return 1;
    NSApplication *app = [(id)NSClassFromString(@"NSApplication") sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    NSOpenPanel *panel = [(id)NSClassFromString(@"NSOpenPanel") openPanel];
    if (!panel || !app) return 1;
    panel.message = [NSString stringWithFormat:@"Install an iOS simulator app on %@.", deviceName];
    panel.prompt = @"Install";
    UTType *appType = [NSClassFromString(@"UTType") typeWithIdentifier:@"com.apple.application-bundle"];
    if (appType) panel.allowedContentTypes = @[appType];
    panel.resolvesAliases = NO;
    panel.allowsMultipleSelection = NO;
    [app activate];
    if ([panel runModal] != NSModalResponseOK) return deviceResult(@{ @"cancelled": @YES });
    NSURL *url = panel.URL;
    NSNumber *directory = nil, *symlink = nil;
    if (!url.isFileURL || ![url.pathExtension.lowercaseString isEqualToString:@"app"]
        || ![url getResourceValue:&directory forKey:NSURLIsDirectoryKey error:nil] || !directory.boolValue
        || ![url getResourceValue:&symlink forKey:NSURLIsSymbolicLinkKey error:nil] || symlink.boolValue)
        return deviceResult(@{ @"error": @"Choose an iOS simulator .app build." });
    // The executable in a simulator build is a top-level file, unlike a Mac bundle.
    NSURL *executable = [NSBundle bundleWithURL:url].executableURL;
    NSNumber *regular = nil;
    if (![executable.URLByDeletingLastPathComponent.path isEqualToString:url.path]
        || ![executable getResourceValue:&regular forKey:NSURLIsRegularFileKey error:nil] || !regular.boolValue
        || ![executable getResourceValue:&symlink forKey:NSURLIsSymbolicLinkKey error:nil] || symlink.boolValue)
        return deviceResult(@{ @"error": @"Choose a simulator build of the app." });
    return deviceResult(@{ @"path": url.path, @"executable": executable.path });
}

// The viewer divides backing pixels per simulator point by its current DPR.
// Diagonals work for portrait monitors and scaled macOS display modes.
static int displaySizes(id device) {
    if (![device respondsToSelector:sel_registerName("deviceType")]) return 1;
    id type = objectMessage(device, "deviceType");
    SEL density = sel_registerName("mainScreenDPI"), scale = sel_registerName("mainScreenScale");
    NSMethodSignature *dpiSignature = [type methodSignatureForSelector:density];
    NSMethodSignature *scaleSignature = [type methodSignatureForSelector:scale];
    if (dpiSignature.numberOfArguments != 2 || strcmp(dpiSignature.methodReturnType, @encode(CGSize)) ||
        scaleSignature.numberOfArguments != 2 || strcmp(scaleSignature.methodReturnType, @encode(float))) return 1;
    CGSize dpi = ((CGSize(*)(id, SEL))objc_msgSend)(type, density);
    double factor = ((float(*)(id, SEL))objc_msgSend)(type, scale);
    if (!isfinite(factor) || factor <= 0 || !isfinite(dpi.width) || dpi.width <= 0 || dpi.width != dpi.height) return 1;
    uint32_t count;
    if (CGGetActiveDisplayList(0, NULL, &count) != kCGErrorSuccess || !count) return 1;
    NSMutableData *storage = [NSMutableData dataWithLength:sizeof(CGDirectDisplayID) * count];
    CGDirectDisplayID *ids = storage.mutableBytes;
    if (!ids || CGGetActiveDisplayList(count, ids, &count) != kCGErrorSuccess) return 1;
    NSMutableArray *displays = [NSMutableArray array];
    for (uint32_t i = 0; i < count; ++i) {
        CGRect rect = CGDisplayBounds(ids[i]);
        CGSize mm = CGDisplayScreenSize(ids[i]);
        if (mm.width <= 0 || mm.height <= 0) continue;
        CGDisplayModeRef mode = CGDisplayCopyDisplayMode(ids[i]);
        if (!mode) continue;
        double pixels = hypot(CGDisplayModeGetPixelWidth(mode), CGDisplayModeGetPixelHeight(mode));
        CGDisplayModeRelease(mode);
        double ratio = pixels * 25.4 / hypot(mm.width, mm.height) * factor / dpi.width;
        if (ratio > 0 && isfinite(ratio)) [displays addObject:@{
            @"x": @(rect.origin.x), @"y": @(rect.origin.y),
            @"width": @(rect.size.width), @"height": @(rect.size.height), @"pixelsPerPoint": @(ratio)
        }];
    }
    return deviceResult(@{@"displays": displays});
}

static int deviceOperations(int argc, char **argv) {
    if (argc != 4) return 2;
    NSString *command = @(argv[2]), *identifier = @(argv[3]);
    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW | RTLD_GLOBAL)) return 1;
    NSError *error = nil;
    Class serviceClass = NSClassFromString(@"SimServiceContext");
    SEL initialize = sel_registerName("initWithDeveloperDir:connectionType:error:");
    if (![serviceClass instancesRespondToSelector:initialize]) return 1;
    id service = ((id(*)(id, SEL, id, long long, NSError **))objc_msgSend)([serviceClass alloc], initialize, developerDirectory(), 0, &error);
    SEL deviceSet = sel_registerName("defaultDeviceSetWithError:");
    if (![service respondsToSelector:deviceSet]) return 1;
    id devices = ((id(*)(id, SEL, NSError **))objc_msgSend)(service, deviceSet, &error);
    for (id device in objectMessage(devices, "devices")) {
        NSUUID *uuid = objectMessage(device, "UDID");
        if (![uuid.UUIDString isEqualToString:identifier]) continue;
        if (![objectMessage(device, "stateString") isEqualToString:@"Booted"]) break;
        if ([command isEqualToString:@"displays"]) return displaySizes(device);
        if ([command isEqualToString:@"choose"]) return chooseSimulatorApp(objectMessage(device, "name"));
        if ([command isEqualToString:@"apps"]) {
            SEL list = sel_registerName("installedAppsWithError:");
            if (![device respondsToSelector:list]) break;
            id apps = ((id(*)(id, SEL, NSError **))objc_msgSend)(device, list, &error);
            if (![apps isKindOfClass:NSDictionary.class]) break;
            NSMutableArray *items = [NSMutableArray array];
            for (NSString *bundle in apps) {
                NSDictionary *info = apps[bundle];
                if (![info isKindOfClass:NSDictionary.class] || ![bundle isKindOfClass:NSString.class] || [info[@"IsHidden"] boolValue]) continue;
                NSString *name = info[@"CFBundleDisplayName"] ?: info[@"CFBundleName"];
                if (![name isKindOfClass:NSString.class] || name.length == 0) name = bundle;
                [items addObject:@{ @"id": bundle, @"name": name, @"user": [info[@"ApplicationType"] isEqual:@"User"] ? @YES : @NO }];
            }
            return deviceResult(@{ @"apps": items });
        }
        if ([command isEqualToString:@"show-keyboard"] || [command isEqualToString:@"hide-keyboard"]) {
            SEL key = sel_registerName("setHardwareKeyboardEnabled:keyboardType:error:");
            if (![device respondsToSelector:key]) break;
            BOOL hardware = [command isEqualToString:@"hide-keyboard"];
            if (((BOOL(*)(id, SEL, BOOL, unsigned char, NSError **))objc_msgSend)(device, key, hardware, 0, &error))
                return deviceResult(@{ @"ok": @YES });
        }
        break;
    }
    return 1;
}
