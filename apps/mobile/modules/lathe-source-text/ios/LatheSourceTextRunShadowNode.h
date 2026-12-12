#pragma once

#include <react/renderer/components/LatheSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/LatheSourceTextSpec/Props.h>
#include <react/renderer/components/LatheSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char LatheSourceTextRunComponentName[];

using LatheSourceTextRunShadowNode =
    ConcreteViewShadowNode<LatheSourceTextRunComponentName, LatheSourceTextRunProps,
                           LatheSourceTextRunEventEmitter, LatheSourceTextRunState>;
} // namespace facebook::react
