#pragma once

#include "HybridLatheHighlightsSpec.hpp"

namespace margelo::nitro::lathehighlights {

class HybridLatheHighlights : public HybridLatheHighlightsSpec {
public:
  HybridLatheHighlights() : HybridObject(TAG) {}

  std::optional<std::shared_ptr<ArrayBuffer>> tokenize(SourceText source,
                                                       double language) override;
};

} // namespace margelo::nitro::lathehighlights
