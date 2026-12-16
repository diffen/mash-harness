#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <stdbool.h>
#include <stdint.h>

typedef void (*MashCallback)(const char *);
static MashCallback onClick, onError;

// Only the main queue changes this table. A request can close while the user
// grants permission or while the system adds a notification.
static NSMutableDictionary<NSNumber *, NSString *> *prompts;
static UNUserNotificationCenter *center;
static NSString *const promptPrefix = @"mash.request.";

static void removeAlerts(NSArray<NSString *> *identifiers) {
    if (!identifiers.count) return;
    [center removePendingNotificationRequestsWithIdentifiers:identifiers];
    [center removeDeliveredNotificationsWithIdentifiers:identifiers];
}

static void openTask(NSDictionary *info) {
    NSString *conversation = info[@"conversation"];
    if ([conversation isKindOfClass:NSString.class] && conversation.length)
        onClick(conversation.UTF8String);
}

@interface MashNotifications : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation MashNotifications
- (void)userNotificationCenter:(UNUserNotificationCenter *)sender
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))done {
    UNNotificationPresentationOptions options =
        UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList;
    if (notification.request.content.sound) options |= UNNotificationPresentationOptionSound;
    done(options);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)sender
 didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))done {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier])
        openTask(response.notification.request.content.userInfo);
    done();
}
@end

// A standalone 'tauri dev' executable has no app bundle. UserNotifications
// raises an exception there. Use the older delegate only in that environment.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
@interface MashDevNotifications : NSObject <NSUserNotificationCenterDelegate>
@end
@implementation MashDevNotifications
- (BOOL)userNotificationCenter:(NSUserNotificationCenter *)sender
     shouldPresentNotification:(NSUserNotification *)notification {
    return YES;
}
- (void)userNotificationCenter:(NSUserNotificationCenter *)sender
       didActivateNotification:(NSUserNotification *)notification {
    openTask(notification.userInfo);
}
@end

static void showDevAlert(NSString *identifier, NSString *title, NSString *body,
                         NSDictionary *info, bool sound) {
    NSUserNotification *alert = [NSUserNotification new];
    alert.identifier = identifier;
    alert.title = title;
    alert.informativeText = body;
    alert.userInfo = info;
    if (sound) alert.soundName = @"Ping";
    [NSUserNotificationCenter.defaultUserNotificationCenter deliverNotification:alert];
}

static void removeDevAlerts(NSArray<NSString *> *identifiers) {
    NSUserNotificationCenter *dev = NSUserNotificationCenter.defaultUserNotificationCenter;
    for (NSUserNotification *alert in dev.deliveredNotifications) {
        if ([identifiers containsObject:alert.identifier]) [dev removeDeliveredNotification:alert];
    }
}

void mash_notifications_install(MashCallback click, MashCallback error) {
    // Both notification centers hold weak references to their delegates.
    static id delegate;
    onClick = click;
    onError = error;
    prompts = [NSMutableDictionary new];
    if (!NSBundle.mainBundle.bundleIdentifier) {
        delegate = [MashDevNotifications new];
        NSUserNotificationCenter.defaultUserNotificationCenter.delegate = delegate;
        return;
    }
    center = UNUserNotificationCenter.currentNotificationCenter;
    delegate = [MashNotifications new];
    center.delegate = delegate;

    // A previous process may have stopped before it removed its prompts.
    [center getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *alerts) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSMutableArray *old = [NSMutableArray new];
            for (UNNotification *alert in alerts) {
                NSString *key = alert.request.identifier;
                if ([key hasPrefix:promptPrefix] && ![prompts.allValues containsObject:key])
                    [old addObject:key];
            }
            removeAlerts(old);
        });
    }];
}
#pragma clang diagnostic pop

void mash_notification_show(uint32_t number, const char *conversation, const char *title,
                            const char *body, bool sound, bool prompt) {
    NSString *key = [(prompt ? promptPrefix : @"mash.notice.")
        stringByAppendingString:NSUUID.UUID.UUIDString];
    NSNumber *token = @(number);
    if (prompt) prompts[token] = key;
    NSDictionary *info = @{@"conversation": @(conversation)};
    if (!center) {
        showDevAlert(key, @(title), @(body), info, sound);
        return;
    }

    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = @(title);
    content.body = @(body);
    content.userInfo = info;
    if (sound) content.sound = [UNNotificationSound soundNamed:@"Ping.aiff"];
    UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:key
        content:content trigger:nil];
    UNAuthorizationOptions options = UNAuthorizationOptionAlert | UNAuthorizationOptionSound |
                                     UNAuthorizationOptionBadge;
    [center requestAuthorizationWithOptions:options completionHandler:^(BOOL allowed, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (prompt && ![prompts[token] isEqualToString:key]) return;
            if (!allowed || error) {
                if (prompt) [prompts removeObjectForKey:token];
                if (error) onError(error.localizedDescription.UTF8String);
                return;
            }
            [center addNotificationRequest:request withCompletionHandler:^(NSError *failure) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (failure) onError(failure.localizedDescription.UTF8String);
                    if (prompt && ![prompts[token] isEqualToString:key]) removeAlerts(@[key]);
                });
            }];
        });
    }];
}

void mash_notification_remove(uint32_t number) {
    NSString *key = prompts[@(number)];
    if (!key) return;
    [prompts removeObjectForKey:@(number)];
    if (center) removeAlerts(@[key]);
    else removeDevAlerts(@[key]);
}

void mash_notifications_shutdown(void) {
    NSArray *keys = prompts.allValues;
    [prompts removeAllObjects];
    if (center) removeAlerts(keys);
    else if (keys.count) removeDevAlerts(keys);
}
