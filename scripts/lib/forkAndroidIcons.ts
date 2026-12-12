/**
 * Fork-only. Composes Lathe's Android icons from its Icon Composer layers (128-point SVGs) for
 * scripts/fork-export-android-icons.ts. Android shows the middle 72dp of a 108dp adaptive canvas,
 * so a 192-point view centred on the iOS canvas puts the caret where iOS puts it.
 */
export type IconVariant = "dev" | "nightly" | "prod";

const ICON_POINTS = 128;
const ADAPTIVE_POINTS = (ICON_POINTS * 108) / 72;
const BLEED = (ADAPTIVE_POINTS - ICON_POINTS) / 2;
const FULL_BLEED = `x="${-BLEED}" y="${-BLEED}" width="${ADAPTIVE_POINTS}" height="${ADAPTIVE_POINTS}"`;
// The caret and tip span 25.15..102.85 by 23.6..101.3; status bar icons draw them nearly full bleed.
const NOTIFICATION_VIEW_BOX = "19 17.45 90 90";

const svg = (viewBox: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`;
const adaptive = (body: string) =>
  svg(`${-BLEED} ${-BLEED} ${ADAPTIVE_POINTS} ${ADAPTIVE_POINTS}`, body);
const contents = (layer: string) =>
  layer.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
const white = (body: string) => body.replace(/fill="#[0-9A-Fa-f]{3,8}"/g, 'fill="#FFFFFF"');

/** An Icon Composer `fill.solid` ("srgb:r,g,b,a" in 0..1) as `#rrggbb`. */
export const androidIconFill = (iconJson: string): string => {
  const solid: string = JSON.parse(iconJson).fill.solid;
  const channels = solid
    .replace(/^srgb:/, "")
    .split(",")
    .slice(0, 3);
  return `#${channels
    .map((c) =>
      Math.round(Number(c) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
};

const gridLines = (grid: string) => {
  const stroke = /<path d="[^"]*"([^>]*?)\/?>/.exec(contents(grid))?.[1]?.trim() ?? "";
  const spacing = 8;
  const lines: string[] = [];
  for (let at = -BLEED; at <= ICON_POINTS + BLEED; at += spacing) {
    lines.push(
      `M${at} ${-BLEED}V${ICON_POINTS + BLEED}`,
      `M${-BLEED} ${at}H${ICON_POINTS + BLEED}`,
    );
  }
  return `<path d="${lines.join("")}" ${stroke}/>`;
};

export const androidIconSvgs = (layers: {
  readonly fill: string;
  readonly caret: string;
  readonly tip: string;
  readonly glow?: string;
  readonly grid?: string;
}) => {
  const mark = contents(layers.caret) + contents(layers.tip);
  const backdrop =
    `<rect ${FULL_BLEED} fill="${layers.fill}"/>` +
    (layers.glow
      ? contents(layers.glow).replace(/<rect width="128" height="128"/, `<rect ${FULL_BLEED}`)
      : "") +
    (layers.grid ? gridLines(layers.grid) : "");
  return {
    foreground: adaptive(mark),
    monochrome: adaptive(white(mark)),
    notification: svg(NOTIFICATION_VIEW_BOX, white(mark)),
    background: adaptive(backdrop),
  };
};
