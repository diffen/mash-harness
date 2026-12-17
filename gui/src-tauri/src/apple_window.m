#import <AppKit/AppKit.h>

// Let AppKit finish the launch or reopen event before we raise the window.
// ARC keeps the window alive until this block runs on the main queue.
void mash_present_window(NSWindow *window) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (NSApp.hidden) [NSApp unhide:nil];
        if (window.miniaturized) [window deminiaturize:nil];
        if (@available(macOS 14.0, *)) [NSApp activate];
        [window makeKeyAndOrderFront:nil];
        // Activation can still be pending. Raise the window once without
        // changing its level, so the user can switch to another app.
        [window orderFrontRegardless];
    });
}
