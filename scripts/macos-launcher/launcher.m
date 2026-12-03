#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/file.h>
#include <unistd.h>

static NSURL *workspaceURL(void) {
    return [NSURL URLWithString:@"http://127.0.0.1:23390/"];
}

// Services inherit the application's Aqua session and its explicit runtime environment.
static NSDictionary *runtimeEnvironment(void) {
    NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
    for (NSString *key in env.allKeys) {
        for (NSString *prefix in @[@"SSH_", @"ANTHROPIC_", @"CLAUDE_", @"WORKLITE_", @"XPC_", @"__CF"]) {
            if ([key hasPrefix:prefix]) { [env removeObjectForKey:key]; break; }
        }
    }
    [env removeObjectsForKeys:@[@"PWD", @"OLDPWD"]];
    env[@"NODE"] = @WORKLITE_NODE;
    env[@"PATH"] = [NSString stringWithFormat:@"%@/.local/bin:%@:/usr/bin:/bin:/usr/sbin:/sbin", env[@"HOME"], @WORKLITE_NODE_DIR];
    return env;
}

@interface WorkLite : NSObject <NSApplicationDelegate, WKNavigationDelegate>
@property(strong) NSWindow *window;
@property(strong) WKWebView *web;
@property(strong) NSTextField *status;
@property(strong) NSTask *runner;
@property(strong) NSFileHandle *log;
@property BOOL ready;
@property BOOL quitting;
@end

@implementation WorkLite
- (void)showWindow {
    [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
    [self showWindow];
    return YES;
}

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1100, 740)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
        backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"WorkLite";
    self.window.releasedWhenClosed = NO;
    self.window.minSize = NSMakeSize(420, 300);
    [self.window center];
    [self.window setFrameAutosaveName:@"WorkLite"];
    self.web = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds];
    self.web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.web.navigationDelegate = self;
    [self.window.contentView addSubview:self.web];
    self.status = [NSTextField wrappingLabelWithString:@"正在启动 WorkLite…"];
    self.status.translatesAutoresizingMaskIntoConstraints = NO;
    [self.window.contentView addSubview:self.status];
    [NSLayoutConstraint activateConstraints:@[
        [self.status.centerXAnchor constraintEqualToAnchor:self.window.contentView.centerXAnchor],
        [self.status.centerYAnchor constraintEqualToAnchor:self.window.contentView.centerYAnchor],
        [self.status.widthAnchor constraintLessThanOrEqualToAnchor:self.window.contentView.widthAnchor multiplier:0.85]
    ]];
    [self showWindow];

    NSURL *logURL = [NSURL fileURLWithPath:[NSHomeDirectory() stringByAppendingPathComponent:@".worklite/logs/runtime.log"]];
    [NSFileManager.defaultManager createDirectoryAtURL:logURL.URLByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:nil];
    self.log = [NSFileHandle fileHandleForWritingAtPath:logURL.path];
    if (!self.log) {
        [NSFileManager.defaultManager createFileAtPath:logURL.path contents:nil attributes:@{NSFilePosixPermissions: @0600}];
        self.log = [NSFileHandle fileHandleForWritingAtPath:logURL.path];
    }
    [self.log seekToEndOfFile];
    self.runner = [[NSTask alloc] init];
    self.runner.executableURL = [NSURL fileURLWithPath:@WORKLITE_NODE];
    self.runner.arguments = @[@"scripts/upgrade-runner.mjs", @"start"];
    self.runner.currentDirectoryURL = [NSURL fileURLWithPath:@WORKLITE_ROOT];
    self.runner.environment = runtimeEnvironment();
    self.runner.standardInput = NSFileHandle.fileHandleWithNullDevice;
    self.runner.standardOutput = self.log ?: NSFileHandle.fileHandleWithNullDevice;
    self.runner.standardError = self.runner.standardOutput;
    __weak WorkLite *weakSelf = self;
    self.runner.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            WorkLite *self = weakSelf;
            self.runner = nil;
            self.ready = task.terminationStatus == 0;
            if (self.quitting) { [NSApp replyToApplicationShouldTerminate:YES]; return; }
            if (self.ready) [self.web loadRequest:[NSURLRequest requestWithURL:workspaceURL()]];
            else self.status.stringValue = @"启动失败，请查看 ~/.worklite/logs/runtime.log";
        });
    };
    NSError *error;
    if (![self.runner launchAndReturnError:&error]) {
        self.runner = nil;
        self.status.stringValue = error.localizedDescription;
    }
}

- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    self.status.hidden = YES;
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (error.code == NSURLErrorCancelled) return;
    self.status.stringValue = error.localizedDescription;
    self.status.hidden = NO;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    self.quitting = YES;
    return self.runner ? NSTerminateLater : NSTerminateNow;
}
- (void)applicationWillTerminate:(NSNotification *)note {
    if (!self.ready) return;
    NSTask *stop = [[NSTask alloc] init];
    stop.executableURL = [NSURL fileURLWithPath:@"/bin/bash"];
    stop.arguments = @[@WORKLITE_ROOT "/scripts/worklite-start.sh", @"stop-services"];
    stop.environment = runtimeEnvironment();
    if ([stop launchAndReturnError:nil]) [stop waitUntilExit];
}
@end

static void installMenus(void) {
    NSMenu *bar = [[NSMenu alloc] init];
    NSMenuItem *app = [bar addItemWithTitle:@"" action:nil keyEquivalent:@""];
    app.submenu = [[NSMenu alloc] initWithTitle:@"WorkLite"];
    [app.submenu addItemWithTitle:@"退出 WorkLite" action:@selector(terminate:) keyEquivalent:@"q"];
    NSMenuItem *edit = [bar addItemWithTitle:@"编辑" action:nil keyEquivalent:@""];
    edit.submenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [edit.submenu addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [edit.submenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit.submenu addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [edit.submenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit.submenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    NSMenuItem *window = [bar addItemWithTitle:@"窗口" action:nil keyEquivalent:@""];
    window.submenu = [[NSMenu alloc] initWithTitle:@"窗口"];
    [window.submenu addItemWithTitle:@"关闭窗口" action:@selector(performClose:) keyEquivalent:@"w"];
    [window.submenu addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    NSApp.windowsMenu = window.submenu;
    NSApp.mainMenu = bar;
}

int main(void) {
    @autoreleasepool {
        NSString *dir = [NSHomeDirectory() stringByAppendingPathComponent:@".worklite"];
        [NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
        int lock = open([[dir stringByAppendingPathComponent:@"launcher.lock"] fileSystemRepresentation], O_RDWR | O_CREAT | O_CLOEXEC, 0600);
        if (lock < 0) return 1;
        if (flock(lock, LOCK_EX | LOCK_NB) != 0) return errno == EWOULDBLOCK ? 0 : 1;

        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        WorkLite * __attribute__((objc_precise_lifetime)) app = [[WorkLite alloc] init];
        NSApp.delegate = app;
        installMenus();
        NSMutableArray * __attribute__((objc_precise_lifetime)) sources = [NSMutableArray array];
        for (NSNumber *number in @[@(SIGTERM), @(SIGINT), @(SIGHUP)]) {
            int sig = number.intValue;
            signal(sig, SIG_IGN);
            dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, sig, 0, dispatch_get_main_queue());
            dispatch_source_set_event_handler(source, ^{ [NSApp terminate:nil]; });
            [sources addObject:source];
            dispatch_resume(source);
        }
        [NSApp run];
        close(lock);
    }
    return 0;
}
