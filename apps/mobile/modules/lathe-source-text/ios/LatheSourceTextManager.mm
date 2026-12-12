#import <React/RCTUIManager.h>
#import <React/RCTViewManager.h>

@interface LatheSourceTextManager : RCTViewManager
@end

@implementation LatheSourceTextManager

RCT_EXPORT_MODULE(LatheSourceText)

- (UIView *)view {
  return [[UIView alloc] init];
}

@end

@interface LatheSourceTextRunManager : RCTViewManager
@end

@implementation LatheSourceTextRunManager

RCT_EXPORT_MODULE(LatheSourceTextRun)

- (UIView *)view {
  return nil;
}

@end
