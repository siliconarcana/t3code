#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot asset export beside export-android-icons.ts; synchronous Node APIs keep it small.
/**
 * Fork-only. Exports the mobile app's Android icons from Lathe's Icon Composer layers in
 * `assets/lathe/<variant>/app-icon.icon`, in place of upstream's export-android-icons.ts, which
 * draws upstream's wordmark. The 128-point iOS canvas maps onto the 72dp Android shows of its 108dp
 * adaptive canvas, so the caret sits where it does on iOS, and backgrounds run full bleed.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import sharp from "sharp";

import { androidIconFill, androidIconSvgs, type IconVariant } from "./lib/forkAndroidIcons.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
const OUTPUT = NodePath.join(ROOT, "apps/mobile/assets");
const ADAPTIVE_SIZE = 432;
const NOTIFICATION_SIZE = 96;

const iconProject = (variant: IconVariant) =>
  NodePath.join(ROOT, "assets/lathe", variant, "app-icon.icon");
const readLayer = (variant: IconVariant, file: string) =>
  NodeFS.readFileSync(NodePath.join(iconProject(variant), "Assets", file), "utf8");
const readFill = (variant: IconVariant) =>
  androidIconFill(NodeFS.readFileSync(NodePath.join(iconProject(variant), "icon.json"), "utf8"));

const svgsFor = (variant: IconVariant) =>
  androidIconSvgs({
    fill: readFill(variant),
    caret: readLayer(variant, "caret.svg"),
    tip: readLayer(variant, "tip.svg"),
    ...(variant === "nightly" ? { glow: readLayer(variant, "glow.svg") } : {}),
    ...(variant === "dev" ? { grid: readLayer(variant, "grid.svg") } : {}),
  });

const rasterize = (svg: string, size: number) =>
  sharp(Buffer.from(svg), { density: 300 }).resize(size, size).png().toBuffer();

const prod = svgsFor("prod");
const outputs: Array<readonly [string, Promise<Buffer>]> = [
  ["android-icon-foreground.png", rasterize(prod.foreground, ADAPTIVE_SIZE)],
  // Dev's light ground needs its own dark caret; apps/mobile/forkMobileConfig.ts picks it.
  ["android-icon-foreground-dev.png", rasterize(svgsFor("dev").foreground, ADAPTIVE_SIZE)],
  ["android-icon-mark.png", rasterize(prod.monochrome, ADAPTIVE_SIZE)],
  ["android-notification-icon.png", rasterize(prod.notification, NOTIFICATION_SIZE)],
  ["android-icon-background-dev.png", rasterize(svgsFor("dev").background, ADAPTIVE_SIZE)],
  ["android-icon-background-nightly.png", rasterize(svgsFor("nightly").background, ADAPTIVE_SIZE)],
];

for (const [name, contents] of outputs) {
  NodeFS.writeFileSync(NodePath.join(OUTPUT, name), await contents);
  console.log(`wrote apps/mobile/assets/${name}`);
}
