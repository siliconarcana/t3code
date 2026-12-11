#pragma once

#include <LatheHighlights/HybridLatheHighlightsSpec.hpp>

namespace margelo::nitro::app::lathehighlights {

class HybridLatheHighlights : public HybridLatheHighlightsSpec {
public:
  HybridLatheHighlights() = default;

  std::optional<ArrayBuffer> tokenize(const std::string& source, double language) override;
};

} // namespace margelo::nitro::app::lathehighlights
