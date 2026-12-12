import type { SVGProps } from "react";

import {
  LATHE_EMBER,
  LATHE_MARK_CARET_PATH,
  LATHE_MARK_TIP_PATH,
  LATHE_MARK_VIEW_BOX,
  LATHE_WORDMARK_CARET_PATH,
  LATHE_WORDMARK_GLYPHS,
  LATHE_WORDMARK_TIP_PATH,
  LATHE_WORDMARK_VIEW_BOX,
} from "@lathe/shared/forkBrandMark";

/** Fork-only. The Lathe brand in place of upstream's wordmark; geometry in `forkBrandMark`. */
export function LatheWordmark({
  caretClassName,
  ...props
}: SVGProps<SVGSVGElement> & {
  /** Colours the caret apart from the word, such as a muted steel beside a white word. */
  caretClassName?: string;
}) {
  return (
    <svg {...props} viewBox={LATHE_WORDMARK_VIEW_BOX} xmlns="http://www.w3.org/2000/svg">
      <path className={caretClassName} d={LATHE_WORDMARK_CARET_PATH} fill="currentColor" />
      <path d={LATHE_WORDMARK_TIP_PATH} fill={LATHE_EMBER} />
      {LATHE_WORDMARK_GLYPHS.map((glyph) => (
        <path
          key={glyph.x}
          d={glyph.d}
          fill="currentColor"
          transform={`translate(${glyph.x} ${glyph.y}) scale(1 -1)`}
        />
      ))}
    </svg>
  );
}

/** The caret alone on a square canvas, for icon slots sized like a glyph. */
export function LatheMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox={LATHE_MARK_VIEW_BOX} xmlns="http://www.w3.org/2000/svg">
      <path d={LATHE_MARK_CARET_PATH} fill="currentColor" />
      <path d={LATHE_MARK_TIP_PATH} fill={LATHE_EMBER} />
    </svg>
  );
}
