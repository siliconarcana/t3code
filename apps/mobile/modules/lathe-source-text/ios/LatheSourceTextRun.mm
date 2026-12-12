#import "LatheSourceTextRun.h"
#import <React/RCTFabricComponentsPlugins.h>
#import "LatheSourceTextRunComponentDescriptor.h"
#import <react/renderer/components/LatheSourceTextSpec/Props.h>
#import <react/renderer/components/LatheSourceTextSpec/RCTComponentViewHelpers.h>

using namespace facebook::react;

@interface LatheSourceTextRun () <RCTLatheSourceTextRunViewProtocol>

@end

@implementation LatheSourceTextRun {
  NSString *_text;
}

+ (ComponentDescriptorProvider)componentDescriptorProvider {
  return concreteComponentDescriptorProvider<
      LatheSourceTextRunComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame {
  if (self = [super initWithFrame:frame]) {
    static const auto defaultProps =
        std::make_shared<const LatheSourceTextRunProps>();
    _props = defaultProps;
  }
  return self;
}

- (void)updateProps:(Props::Shared const &)props
           oldProps:(Props::Shared const &)oldProps {
  const auto &oldViewProps =
      *std::static_pointer_cast<LatheSourceTextRunProps const>(_props);
  const auto &newViewProps =
      *std::static_pointer_cast<LatheSourceTextRunProps const>(props);

  if (newViewProps.text != oldViewProps.text) {
    NSString *text = [NSString stringWithUTF8String:newViewProps.text.c_str()];
    _text = text;
  }

  [super updateProps:props oldProps:oldProps];
}

+ (BOOL)shouldBeRecycled {
  return NO;
}

Class<RCTComponentViewProtocol> LatheSourceTextRunCls(void) {
  return LatheSourceTextRun.class;
}

@end
