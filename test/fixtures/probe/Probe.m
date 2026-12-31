// Simulator-only interaction fixture. The solid pad changes on touchesBegan,
// independently of the viewer's own contact marker. No network or persistence.
#import <UIKit/UIKit.h>

@interface Pad : UIView
@property UILabel *status;
@property UIView *releaseMarker;
@property NSUInteger count;
@property NSUInteger maxContacts;
@property CGPoint origin;
@property CGFloat travel;
@property NSTimeInterval start;
@end
@implementation Pad
- (void)show:(NSString *)event {
    self.status.text = [NSString stringWithFormat:@"Taps %lu · %@", (unsigned long)self.count, event];
    self.accessibilityValue = @(self.count).stringValue;
    self.backgroundColor = self.count % 2 ? UIColor.systemGreenColor : UIColor.systemRedColor;
}
- (void)touchesBegan:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    NSUInteger contacts = [event touchesForView:self].count;
    if (contacts == touches.count) {
        self.count++;
        self.travel = 0;
        self.start = event.timestamp;
        self.origin = [touches.anyObject locationInView:self];
    }
    self.maxContacts = MAX(self.maxContacts, contacts);
    [self show:self.maxContacts > 1 ? @"2 touches" : @"Down"];
}
- (void)touchesMoved:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    CGPoint p = [touches.anyObject locationInView:self];
    self.travel = MAX(self.travel, hypot(p.x-self.origin.x, p.y-self.origin.y));
    [self show:self.maxContacts > 1 ? @"2 touches" : @"Drag"];
}
- (void)touchesEnded:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    [self show:self.maxContacts > 1 ? @"2 touches" : self.travel > 6 ? @"Drag" : event.timestamp - self.start >= 0.45 ? @"Hold" : @"Tap"];
    if ([event touchesForView:self].count == touches.count) {
        self.maxContacts = 0;
        self.releaseMarker.backgroundColor = self.count % 2 ? UIColor.whiteColor : UIColor.blackColor;
    }
}
- (void)touchesCancelled:(NSSet<UITouch *> *)touches withEvent:(UIEvent *)event {
    self.maxContacts = 0;
    [self show:@"Cancelled"];
}
@end

// Keep a horizontal target visible at every portrait scroll position.
// Xcode can flatten both page labels into the cell, even when one is clipped.
@interface ProbeStrip : UIScrollView
@end
@implementation ProbeStrip
- (NSString *)accessibilityLabel {
    return self.contentOffset.x >= self.bounds.size.width / 2 ? @"Page 2" : @"Page 1";
}
@end

static UIScrollView *pageStrip(void) {
    UIScrollView *strip = [[ProbeStrip alloc] initWithFrame:CGRectMake(0, 0, 120, 36)];
    strip.isAccessibilityElement = YES;
    strip.accessibilityIdentifier = @"probe.page";
    strip.contentSize = CGSizeMake(240, 36);
    strip.pagingEnabled = YES;
    strip.bounces = NO;
    strip.showsHorizontalScrollIndicator = NO;
    strip.scrollsToTop = NO;
    for (NSInteger i = 0; i < 2; i++) {
        UILabel *page = [[UILabel alloc] initWithFrame:CGRectMake(i * 120, 0, 120, 36)];
        page.text = i ? @"‹ 2" : @"1 ›";
        page.textAlignment = NSTextAlignmentCenter;
        page.font = [UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
        page.textColor = UIColor.secondaryLabelColor;
        page.isAccessibilityElement = NO;
        [strip addSubview:page];
    }
    return strip;
}

@interface Probe : UIViewController <UITableViewDataSource, UITextFieldDelegate>
@end
@implementation Probe {
    Pad *_pad;
    UILabel *_status;
    UIButton *_animate;
    UITextField *_text;
    UISlider *_slider;
    UITableView *_list;
    UIView *_bar;
    CADisplayLink *_clock;
}
- (void)viewDidLoad {
    [super viewDidLoad];
    UIApplication.sharedApplication.idleTimerDisabled = YES;
    self.view.backgroundColor = UIColor.systemBackgroundColor;
    _status = [UILabel new];
    _status.accessibilityIdentifier = @"probe.status";
    _status.font = [UIFont monospacedDigitSystemFontOfSize:16 weight:UIFontWeightMedium];
    _status.adjustsFontSizeToFitWidth = YES;
    _pad = [Pad new];
    _pad.status = _status;
    _pad.multipleTouchEnabled = YES;
    _pad.isAccessibilityElement = YES;
    _pad.accessibilityTraits = UIAccessibilityTraitButton;
    _pad.accessibilityIdentifier = @"probe.tile";
    _pad.accessibilityLabel = @"Tap pad";
    // The dark/light square changes on the final lift only. A contact that
    // starts but never finishes must fail the separate release measurement.
    _pad.releaseMarker = [UIView new];
    _pad.releaseMarker.userInteractionEnabled = NO;
    _pad.releaseMarker.backgroundColor = UIColor.blackColor;
    [_pad addSubview:_pad.releaseMarker];
    [_pad show:@"Ready"];
    _animate = [UIButton buttonWithType:UIButtonTypeSystem];
    [_animate setTitle:@"Animate" forState:UIControlStateNormal];
    [_animate addTarget:self action:@selector(toggle) forControlEvents:UIControlEventTouchUpInside];
    _animate.accessibilityIdentifier = @"probe.animate";
    _text = [UITextField new];
    _text.delegate = self;
    _text.borderStyle = UITextBorderStyleRoundedRect;
    _text.placeholder = @"Enter text";
    _text.autocorrectionType = UITextAutocorrectionTypeNo;
    _text.autocapitalizationType = UITextAutocapitalizationTypeNone;
    _text.accessibilityIdentifier = @"probe.text";
    _slider = [UISlider new];
    _slider.value = 0.5;
    _slider.accessibilityIdentifier = @"probe.slider";
    _list = [UITableView new];
    _list.dataSource = self;
    _list.accessibilityIdentifier = @"probe.list";
    _list.keyboardDismissMode = UIScrollViewKeyboardDismissModeOnDrag;
    _bar = [UIView new];
    _bar.backgroundColor = UIColor.systemBlueColor;
    for (UIView *v in @[_status, _animate, _pad, _text, _slider, _list, _bar]) [self.view addSubview:v];
}
- (BOOL)textFieldShouldReturn:(UITextField *)field { [field resignFirstResponder]; return YES; }
- (NSInteger)tableView:(UITableView *)view numberOfRowsInSection:(NSInteger)section { return 100; }
- (UITableViewCell *)tableView:(UITableView *)view cellForRowAtIndexPath:(NSIndexPath *)index {
    BOOL paged = index.row % 3 == 1;
    NSString *kind = paged ? @"paged" : @"row";
    UITableViewCell *cell = [view dequeueReusableCellWithIdentifier:kind] ?: [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:kind];
    if (paged && !cell.accessoryView) cell.accessoryView = pageStrip();
    UIListContentConfiguration *content = [cell defaultContentConfiguration];
    content.text = [NSString stringWithFormat:@"Row %ld", (long)index.row+1];
    cell.contentConfiguration = content;
    return cell;
}
- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    CGFloat h = self.view.bounds.size.height, w = self.view.bounds.size.width;
    CGFloat margin = MAX(16, self.view.safeAreaInsets.left);
    CGFloat top = MAX(h * .115, self.view.safeAreaInsets.top + 15);
    _status.frame = CGRectMake(margin, top-18, w-2*margin-88, 36);
    _animate.frame = CGRectMake(w-margin-84, top-20, 84, 40);
    _pad.frame = CGRectMake(margin, top+22, w-2*margin, h*.36-top-22);
    _pad.releaseMarker.frame = CGRectMake(w*.75-margin-16, h*.26-top-38, 32, 32);
    _bar.frame = CGRectMake(margin, h*.37, 42, MAX(5,h*.015));
    _text.frame = CGRectMake(margin, h*.45-18, w-2*margin, 36);
    _slider.frame = CGRectMake(margin, h*.535-15, w-2*margin, 30);
    _list.frame = CGRectMake(margin, h*.60, w-2*margin, h*.4-self.view.safeAreaInsets.bottom);
}
- (void)tick:(CADisplayLink *)link {
    CGFloat margin = CGRectGetMinX(_pad.frame);
    CGFloat x = .5 + .5*sin(link.timestamp*4);
    _bar.center = CGPointMake(margin+21+x*(_pad.bounds.size.width-42), _bar.center.y);
}
- (void)toggle {
    if (_clock) { [_clock invalidate]; _clock = nil; }
    else {
        _clock = [CADisplayLink displayLinkWithTarget:self selector:@selector(tick:)];
        _clock.preferredFramesPerSecond = 60;
        [_clock addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
    }
    [_animate setTitle:_clock ? @"Stop" : @"Animate" forState:UIControlStateNormal];
}
@end

@interface Delegate : UIResponder <UIApplicationDelegate, UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@end
@implementation Delegate
- (UISceneConfiguration *)application:(UIApplication *)application configurationForConnectingSceneSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    UISceneConfiguration *configuration = [[UISceneConfiguration alloc] initWithName:nil sessionRole:session.role];
    configuration.delegateClass = Delegate.class;
    return configuration;
}
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
    self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
    self.window.rootViewController = [Probe new];
    [self.window makeKeyAndVisible];
}
@end

int main(int argc, char *argv[]) {
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(Delegate.class)); }
}
