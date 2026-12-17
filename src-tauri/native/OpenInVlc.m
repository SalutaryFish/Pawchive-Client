#import <UIKit/UIKit.h>

static BOOL shareDownload(UIApplication *app, NSString *path) {
    UIViewController *root = nil;
    for (UIScene *scene in app.connectedScenes) {
        if (scene.activationState == UISceneActivationStateForegroundActive &&
            [scene isKindOfClass:UIWindowScene.class]) {
            root = ((UIWindowScene *)scene).keyWindow.rootViewController;
            if (root) break;
        }
    }
    if (!root && [app.delegate respondsToSelector:@selector(window)]) {
        root = app.delegate.window.rootViewController;
    }
    if (!root.view.window || root.presentedViewController) return NO;
    UIActivityViewController *sheet = [[UIActivityViewController alloc]
        initWithActivityItems:@[[NSURL fileURLWithPath:path]] applicationActivities:nil];
    sheet.popoverPresentationController.sourceView = root.view;
    sheet.popoverPresentationController.sourceRect = CGRectMake(
        CGRectGetMidX(root.view.bounds), CGRectGetMidY(root.view.bounds), 1, 1);
    [root presentViewController:sheet animated:YES completion:nil];
    return YES;
}

// Called on the blocking pool. UIKit handles sharing across app sandboxes.
bool pawchive_open_in_vlc(const char *source, bool local) {
    @autoreleasepool {
        NSString *value = [NSString stringWithUTF8String:source];
        if (!value) return false;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block BOOL opened = NO;
        dispatch_async(dispatch_get_main_queue(), ^{
            UIApplication *app = UIApplication.sharedApplication;
            if (app.applicationState != UIApplicationStateActive) {
                dispatch_semaphore_signal(done);
            } else if (local) {
                opened = shareDownload(app, value);
                dispatch_semaphore_signal(done);
            } else {
                [app openURL:[NSURL URLWithString:value] options:@{} completionHandler:^(BOOL ok) {
                    opened = ok;
                    dispatch_semaphore_signal(done);
                }];
            }
        });
        return dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) == 0 && opened;
    }
}
