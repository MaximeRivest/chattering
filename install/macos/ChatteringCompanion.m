// install/macos/ChatteringCompanion.m — Native macOS launcher for Chattering Companion (design/135).
//
// Why Objective-C instead of a shell script?
// macOS Launch Services delivers custom URL schemes (`chattering-companion://connect?hub=...`)
// via Apple Events (`application:openURLs:` / `kAEGetURL`), NEVER via shell `argv[1]`.
// This tiny Cocoa wrapper receives both Finder double-clicks and `chattering-companion://`
// links, forwards any deep link safely via `--deep-link=<url>` to the bundled Node.js
// `companion/desktop-companion.js`, detaches the background daemon, and surfaces fatal
// startup errors via a native NSAlert instead of failing silently.
//
// Build on macOS:
//   clang -fobjc-arc -framework Cocoa -O2 -Wall -Wextra -o ChatteringCompanion ChatteringCompanion.m

#import <Cocoa/Cocoa.h>
#import <crt_externs.h>
#import <fcntl.h>
#import <spawn.h>
#import <sys/stat.h>
#import <sys/wait.h>
#import <unistd.h>

@interface CompanionAppDelegate : NSObject <NSApplicationDelegate>
@property (nonatomic, copy) NSString *pendingUrl;
@property (nonatomic, assign) BOOL launched;
@end

@implementation CompanionAppDelegate

- (void)showAlert:(NSString *)title message:(NSString *)message {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.alertStyle = NSAlertStyleCritical;
  alert.messageText = title ?: @"Chattering Companion";
  alert.informativeText = message ?: @"Unknown startup error.";
  [alert addButtonWithTitle:@"OK"];
  [NSApp activateIgnoringOtherApps:YES];
  [alert runModal];
}

- (NSString *)logFilePath {
  NSString *logsDir = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Logs"];
  [[NSFileManager defaultManager] createDirectoryAtPath:logsDir
                            withIntermediateDirectories:YES
                                             attributes:nil
                                                  error:nil];
  return [logsDir stringByAppendingPathComponent:@"Chattering Companion.log"];
}

- (NSString *)tailOfLogAtPath:(NSString *)logPath {
  NSData *data = [NSData dataWithContentsOfFile:logPath];
  if (!data || data.length == 0) return @"";
  NSUInteger take = MIN(data.length, (NSUInteger)2048);
  NSData *slice = [data subdataWithRange:NSMakeRange(data.length - take, take)];
  NSString *text = [[NSString alloc] initWithData:slice encoding:NSUTF8StringEncoding];
  if (!text) return @"";
  NSArray<NSString *> *lines = [text componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]];
  NSMutableArray<NSString *> *nonEmpty = [NSMutableArray array];
  for (NSString *line in lines) {
    NSString *trimmed = [line stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length > 0 && ![trimmed hasPrefix:@"--- "]) {
      [nonEmpty addObject:trimmed];
    }
  }
  NSUInteger count = nonEmpty.count;
  if (count == 0) return @"";
  NSRange range = NSMakeRange(count > 4 ? count - 4 : 0, count > 4 ? 4 : count);
  return [[nonEmpty subarrayWithRange:range] componentsJoinedByString:@"\n"];
}

- (void)launchCompanionWithUrl:(NSString *)deepLinkUrl {
  NSString *resources = [[NSBundle mainBundle] resourcePath];
  NSString *appDir = [resources stringByAppendingPathComponent:@"app"];
  NSString *nodeBin = [appDir stringByAppendingPathComponent:@"runtime/node/bin/node"];
  NSString *scriptPath = [appDir stringByAppendingPathComponent:@"companion/desktop-companion.js"];
  NSString *defaultsPath = [appDir stringByAppendingPathComponent:@"companion-defaults.json"];

  NSFileManager *fm = [NSFileManager defaultManager];
  if (![fm isExecutableFileAtPath:nodeBin] || ![fm fileExistsAtPath:scriptPath]) {
    [self showAlert:@"Chattering Companion is incomplete"
            message:@"The bundled Node.js runtime or companion script is missing. Reinstall Chattering Companion from the disk image."];
    return;
  }

  NSString *logPath = [self logFilePath];
  int logFd = open(logPath.fileSystemRepresentation, O_WRONLY | O_CREAT | O_APPEND, 0600);
  if (logFd >= 0) {
    NSDateFormatter *fmt = [[NSDateFormatter alloc] init];
    fmt.dateFormat = @"yyyy-MM-dd HH:mm:ss";
    NSString *header = [NSString stringWithFormat:@"\n--- %@: Chattering Companion opened\n", [fmt stringFromDate:[NSDate date]]];
    NSData *hData = [header dataUsingEncoding:NSUTF8StringEncoding];
    if (hData) {
      ssize_t ignored = write(logFd, hData.bytes, hData.length);
      (void)ignored;
    }
  }

  NSMutableArray<NSString *> *args = [NSMutableArray arrayWithObjects:nodeBin, scriptPath, @"--open", nil];
  if ([fm fileExistsAtPath:defaultsPath]) {
    [args addObject:[NSString stringWithFormat:@"--defaults=%@", defaultsPath]];
  }
  if (deepLinkUrl.length > 0 && [[deepLinkUrl lowercaseString] hasPrefix:@"chattering-companion:"]) {
    [args addObject:[NSString stringWithFormat:@"--deep-link=%@", deepLinkUrl]];
  }

  NSUInteger argc = args.count;
  char **cargv = calloc(argc + 1, sizeof(char *));
  for (NSUInteger i = 0; i < argc; i++) {
    cargv[i] = strdup(args[i].UTF8String);
  }
  cargv[argc] = NULL;

  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  int devNull = open("/dev/null", O_RDONLY);
  if (devNull >= 0) {
    posix_spawn_file_actions_adddup2(&actions, devNull, STDIN_FILENO);
  }
  if (logFd >= 0) {
    posix_spawn_file_actions_adddup2(&actions, logFd, STDOUT_FILENO);
    posix_spawn_file_actions_adddup2(&actions, logFd, STDERR_FILENO);
  }

  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP);
  posix_spawnattr_setpgroup(&attr, 0);

  pid_t pid = 0;
  int rc = posix_spawn(&pid, nodeBin.fileSystemRepresentation, &actions, &attr, cargv, *_NSGetEnviron());

  posix_spawn_file_actions_destroy(&actions);
  posix_spawnattr_destroy(&attr);
  if (devNull >= 0) close(devNull);
  if (logFd >= 0) close(logFd);
  for (NSUInteger i = 0; i < argc; i++) free(cargv[i]);
  free(cargv);

  if (rc != 0) {
    [self showAlert:@"Chattering Companion could not start"
            message:[NSString stringWithFormat:@"Failed to launch bundled runtime (error %d).\n\nDetails: ~/Library/Logs/Chattering Companion.log", rc]];
    return;
  }

  // Wait briefly to catch immediate startup/deep-link rejection errors while allowing
  // either clean single-instance handoff (exit 0) or detached background daemon (running).
  for (int i = 0; i < 30; i++) {
    int status = 0;
    pid_t res = waitpid(pid, &status, WNOHANG);
    if (res == pid) {
      if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
        return; // Reused existing running companion cleanly.
      }
      NSString *tail = [self tailOfLogAtPath:logPath];
      NSString *detail = tail.length > 0 ? tail : @"The companion stopped unexpectedly.";
      [self showAlert:@"Chattering Companion could not start"
              message:[NSString stringWithFormat:@"%@\n\nDetails: ~/Library/Logs/Chattering Companion.log", detail]];
      return;
    }
    usleep(50000); // 50ms * 30 = 1.5s
  }
}

- (void)handleGetURLEvent:(NSAppleEventDescriptor *)event withReplyEvent:(NSAppleEventDescriptor *)replyEvent {
  (void)replyEvent;
  NSString *urlStr = [[event paramDescriptorForKeyword:keyDirectObject] stringValue];
  if (urlStr.length > 0) {
    if (self.launched) {
      [self launchCompanionWithUrl:urlStr];
    } else {
      self.pendingUrl = urlStr;
    }
  }
}

- (void)applicationWillFinishLaunching:(NSNotification *)notification {
  (void)notification;
  [[NSAppleEventManager sharedAppleEventManager]
      setEventHandler:self
          andSelector:@selector(handleGetURLEvent:withReplyEvent:)
        forEventClass:kInternetEventClass
           andEventID:kAEGetURL];
}

- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
  (void)application;
  NSURL *first = urls.firstObject;
  if (!first) return;
  NSString *urlStr = first.absoluteString;
  if (self.launched) {
    [self launchCompanionWithUrl:urlStr];
    [NSApp terminate:nil];
  } else {
    self.pendingUrl = urlStr;
  }
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  // Also accept direct CLI argument if invoked manually from Terminal.
  NSArray<NSString *> *cliArgs = [[NSProcessInfo processInfo] arguments];
  for (NSUInteger i = 1; i < cliArgs.count; i++) {
    NSString *arg = cliArgs[i];
    if ([[arg lowercaseString] hasPrefix:@"chattering-companion:"]) {
      self.pendingUrl = arg;
      break;
    }
  }

  // Give Launch Services a brief window (150ms) to deliver openURLs: right at startup.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(150 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
    self.launched = YES;
    [self launchCompanionWithUrl:self.pendingUrl];
    [NSApp terminate:nil];
  });
}

@end

int main(int argc, const char *argv[]) {
  (void)argc;
  (void)argv;
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    CompanionAppDelegate *delegate = [[CompanionAppDelegate alloc] init];
    [app setDelegate:delegate];
    [app run];
  }
  return 0;
}
