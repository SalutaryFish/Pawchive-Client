// Built into the Rust library on both Apple platforms.
#import <TargetConditionals.h>
#if TARGET_OS_IOS
#import <MobileVLCKit/MobileVLCKit.h>
#import <UIKit/UIKit.h>
#define PlayerSlider UISlider
#define PlayerButton UIButton
#define PlayerLabel UILabel
#else
#import <Cocoa/Cocoa.h>
#import <VLCKit/VLCKit.h>
#define PlayerSlider NSSlider
#define PlayerButton NSButton
#define PlayerLabel NSTextField
#endif

// All UI and player access stays on the main thread. The Rust blocking
// worker owns one session until dismissal, including a failed presentation.
@interface PawchiveVLC : NSObject
@property(nonatomic, strong) VLCMediaPlayer *player;
@property(nonatomic, strong) PlayerSlider *slider;
@property(nonatomic, strong) PlayerButton *toggle;
@property(nonatomic, strong) PlayerLabel *clock;
@property(nonatomic, strong) NSTimer *timer;
@property(nonatomic, strong) dispatch_semaphore_t done;
@property(nonatomic) int64_t result;
@property(nonatomic) NSInteger elapsed;
@property(nonatomic) NSInteger duration;
#if TARGET_OS_IOS
@property(nonatomic, strong) UIViewController *screen;
#else
@property(nonatomic, strong) NSWindow *sheet;
#endif
@end

@implementation PawchiveVLC
- (void)seek {
#if TARGET_OS_IOS
    self.player.position = self.slider.value;
#else
    self.player.position = self.slider.floatValue;
#endif
}

- (void)togglePlayback {
    if (self.player.isPlaying) [self.player pause];
    else [self.player play];
}

- (void)close {
    if (!self.timer) return;
    [self.timer invalidate];
    self.timer = nil;
    if (self.player.state != VLCMediaPlayerStateError) {
        self.result = ((int64_t)self.duration << 32) | self.elapsed;
    }
    [self.player stop];
    self.player.drawable = nil;
    self.player = nil;
#if TARGET_OS_IOS
    [[NSNotificationCenter defaultCenter] removeObserver:self];
    [self.screen dismissViewControllerAnimated:YES completion:^{
        dispatch_semaphore_signal(self.done);
    }];
#else
    [self.sheet.sheetParent endSheet:self.sheet];
    dispatch_semaphore_signal(self.done);
#endif
}

- (void)tick {
    VLCMediaPlayerState state = self.player.state;
    // VLCKit can pass through Ended between timer ticks and settle on Stopped.
    if (state == VLCMediaPlayerStateError || state == VLCMediaPlayerStateEnded ||
        (state == VLCMediaPlayerStateStopped && self.elapsed > 0)) {
        if (state == VLCMediaPlayerStateEnded ||
            (self.duration > 0 && self.elapsed >= self.duration - 1)) self.elapsed = self.duration;
        [self close];
        return;
    }
    self.duration = MAX(self.duration, self.player.media.length.intValue / 1000);
    if (self.player.time.intValue >= 0) self.elapsed = self.player.time.intValue / 1000;
    NSString *time = [NSString stringWithFormat:@"%ld:%02ld / %ld:%02ld",
        (long)self.elapsed / 60, (long)self.elapsed % 60,
        (long)self.duration / 60, (long)self.duration % 60];
    NSString *title = self.player.isPlaying ? @"Pause" : @"Play";
    self.slider.enabled = self.player.seekable;
#if TARGET_OS_IOS
    [self.toggle setTitle:title forState:UIControlStateNormal];
    if (!self.slider.tracking) self.slider.value = self.player.position;
    self.clock.text = time;
#else
    self.toggle.title = title;
    self.slider.floatValue = self.player.position;
    self.clock.stringValue = time;
#endif
}

#if TARGET_OS_IOS
- (void)background:(NSNotification *)notification {
    [self.player pause];
}
#endif

- (BOOL)start:(NSURL *)url seconds:(int)seconds {
    NSArray *options = @[@"--no-play-and-pause", @"--quiet", @"--no-metadata-network-access"];
#if TARGET_OS_IOS
    UIViewController *root = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (scene.activationState == UISceneActivationStateForegroundActive &&
            [scene isKindOfClass:UIWindowScene.class]) {
            root = ((UIWindowScene *)scene).keyWindow.rootViewController;
            if (root) break;
        }
    }
    // Legacy AppDelegate-based Tauri hosts may have no connected scenes.
    if (!root && [UIApplication.sharedApplication.delegate respondsToSelector:@selector(window)]) {
        root = UIApplication.sharedApplication.delegate.window.rootViewController;
    }
    if (!root || root.presentedViewController || !root.view.window) return NO;
    self.screen = [UIViewController new];
    self.screen.modalPresentationStyle = UIModalPresentationFullScreen;
    UIView *content = self.screen.view;
    content.backgroundColor = UIColor.blackColor;
    UIView *video = [UIView new];
    self.slider = [UISlider new];
    self.slider.continuous = NO;
    [self.slider addTarget:self action:@selector(seek) forControlEvents:UIControlEventValueChanged];
    self.toggle = [UIButton buttonWithType:UIButtonTypeSystem];
    [self.toggle setTitle:@"Pause" forState:UIControlStateNormal];
    [self.toggle addTarget:self action:@selector(togglePlayback) forControlEvents:UIControlEventTouchUpInside];
    UIButton *close = [UIButton buttonWithType:UIButtonTypeSystem];
    [close setTitle:@"Done" forState:UIControlStateNormal];
    [close addTarget:self action:@selector(close) forControlEvents:UIControlEventTouchUpInside];
    self.clock = [UILabel new];
    self.clock.textColor = UIColor.whiteColor;
    self.clock.font = [UIFont monospacedDigitSystemFontOfSize:12 weight:UIFontWeightRegular];
    UIStackView *bar = [[UIStackView alloc] initWithArrangedSubviews:@[self.toggle, self.slider, self.clock, close]];
    UILayoutGuide *bounds = content.safeAreaLayoutGuide;
    self.player = [[VLCMediaPlayer alloc] initWithOptions:options];
    VLCMedia *media = [[VLCMedia alloc] initWithURL:url];
#else
    NSWindow *parent = NSApp.keyWindow ?: NSApp.mainWindow;
    if (!parent || parent.attachedSheet) return NO;
    NSString *path = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"VLCKit.framework"];
#ifdef PAWCHIVE_DEV_VLC
    if (![NSFileManager.defaultManager fileExistsAtPath:path]) path = @PAWCHIVE_DEV_VLC;
#endif
    if (![[NSBundle bundleWithPath:path] load]) return NO;
    NSRect frame = NSMakeRect(0, 0, parent.contentView.bounds.size.width * .95,
                              parent.contentView.bounds.size.height * .9);
    self.sheet = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskBorderless
                                              backing:NSBackingStoreBuffered defer:NO];
    self.sheet.backgroundColor = NSColor.blackColor;
    NSView *content = self.sheet.contentView;
    NSView *bounds = content;
    NSView *video = [[NSClassFromString(@"VLCVideoView") alloc] initWithFrame:frame];
    self.slider = [NSSlider sliderWithValue:0 minValue:0 maxValue:1 target:self action:@selector(seek)];
    self.slider.continuous = NO;
    self.toggle = [NSButton buttonWithTitle:@"Pause" target:self action:@selector(togglePlayback)];
    NSButton *close = [NSButton buttonWithTitle:@"Done" target:self action:@selector(close)];
    close.keyEquivalent = @"\e";
    self.clock = [NSTextField labelWithString:@"0:00 / 0:00"];
    self.clock.font = [NSFont monospacedDigitSystemFontOfSize:12 weight:NSFontWeightRegular];
    self.clock.textColor = NSColor.whiteColor;
    NSStackView *bar = [NSStackView stackViewWithViews:@[self.toggle, self.slider, self.clock, close]];
    self.player = [(VLCMediaPlayer *)[NSClassFromString(@"VLCMediaPlayer") alloc] initWithOptions:options];
    VLCMedia *media = [[NSClassFromString(@"VLCMedia") alloc] initWithURL:url];
#endif
    if (!self.player || !media || !video) return NO;
    bar.spacing = 10;
    video.translatesAutoresizingMaskIntoConstraints = NO;
    bar.translatesAutoresizingMaskIntoConstraints = NO;
    [content addSubview:video];
    [content addSubview:bar];
    [NSLayoutConstraint activateConstraints:@[
        [video.topAnchor constraintEqualToAnchor:bounds.topAnchor],
        [video.leadingAnchor constraintEqualToAnchor:bounds.leadingAnchor],
        [video.trailingAnchor constraintEqualToAnchor:bounds.trailingAnchor],
        [video.bottomAnchor constraintEqualToAnchor:bar.topAnchor],
        [bar.leadingAnchor constraintEqualToAnchor:bounds.leadingAnchor constant:12],
        [bar.trailingAnchor constraintEqualToAnchor:bounds.trailingAnchor constant:-12],
        [bar.bottomAnchor constraintEqualToAnchor:bounds.bottomAnchor],
        [bar.heightAnchor constraintEqualToConstant:52],
    ]];
    [media addOption:@":no-sub-autodetect-file"];
    if (seconds > 0) [media addOption:[NSString stringWithFormat:@":start-time=%d", seconds]];
    self.player.drawable = video;
    self.player.media = media;
#if TARGET_OS_IOS
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(background:)
        name:UIApplicationDidEnterBackgroundNotification object:nil];
    [root presentViewController:self.screen animated:YES completion:^{ [self.player play]; }];
#else
    [parent beginSheet:self.sheet completionHandler:nil];
    [self.player play];
#endif
    self.timer = [NSTimer scheduledTimerWithTimeInterval:0.4 target:self selector:@selector(tick)
                                               userInfo:nil repeats:YES];
    return YES;
}
@end

int64_t pawchive_vlc(const char *source, int seconds) {
    @autoreleasepool {
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block PawchiveVLC *session = nil;
        NSURL *url = [NSURL URLWithString:[NSString stringWithUTF8String:source]];
        dispatch_async(dispatch_get_main_queue(), ^{
            session = [PawchiveVLC new];
            session.result = -1;
            session.done = done;
            if (![session start:url seconds:seconds]) dispatch_semaphore_signal(done);
        });
        dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
        int64_t result = session.result;
        dispatch_async(dispatch_get_main_queue(), ^{ session = nil; });
        return result;
    }
}
