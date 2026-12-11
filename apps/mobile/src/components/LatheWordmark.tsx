import {
  LATHE_EMBER,
  LATHE_MARK_CARET_PATH,
  LATHE_MARK_TIP_PATH,
  LATHE_MARK_VIEW_BOX,
  LATHE_WORDMARK_ASPECT_RATIO,
  LATHE_WORDMARK_CARET_PATH,
  LATHE_WORDMARK_GLYPHS,
  LATHE_WORDMARK_TIP_PATH,
  LATHE_WORDMARK_VIEW_BOX,
} from "@lathe/shared/forkBrandMark";
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

interface Tint {
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}

/** Fork-only. The Lathe wordmark in place of upstream's; geometry in `forkBrandMark`. */
export function LatheWordmark(
  props: Tint & {
    readonly height: number;
    /** Colours the caret apart from the word, such as muted steel beside the word. */
    readonly caret?: Tint;
  },
) {
  const caret = props.caret ?? props;
  return (
    <Svg
      accessibilityLabel="Lathe"
      height={props.height}
      width={props.height * LATHE_WORDMARK_ASPECT_RATIO}
      viewBox={LATHE_WORDMARK_VIEW_BOX}
    >
      <ThemedPath
        d={LATHE_WORDMARK_CARET_PATH}
        color={caret.color}
        colorClassName={caret.colorClassName}
        fill="currentColor"
      />
      <Path d={LATHE_WORDMARK_TIP_PATH} fill={LATHE_EMBER} />
      {LATHE_WORDMARK_GLYPHS.map((glyph) => (
        <ThemedPath
          key={glyph.x}
          d={glyph.d}
          color={props.color}
          colorClassName={props.colorClassName}
          fill="currentColor"
          transform={`translate(${glyph.x} ${glyph.y}) scale(1 -1)`}
        />
      ))}
    </Svg>
  );
}

/** The caret alone on a square canvas, for icon slots sized like a glyph. */
export function LatheMark(props: Tint & { readonly size: number }) {
  return (
    <Svg height={props.size} width={props.size} viewBox={LATHE_MARK_VIEW_BOX}>
      <ThemedPath
        d={LATHE_MARK_CARET_PATH}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <Path d={LATHE_MARK_TIP_PATH} fill={LATHE_EMBER} />
    </Svg>
  );
}
