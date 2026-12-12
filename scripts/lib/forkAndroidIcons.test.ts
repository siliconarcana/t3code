import { describe, expect, it } from "vite-plus/test";

import { androidIconFill, androidIconSvgs } from "./forkAndroidIcons.ts";

const layer = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">${body}</svg>`;
const caret = layer('<polygon points="56.85,23.6 71.15,23.6 71.15,95.29" fill="#AEB4BE"/>');
const tip = layer('<polygon points="65.14,95.29 71.15,95.29 71.15,101.3" fill="#FF5A1F"/>');
const glow = layer(
  '<defs><radialGradient id="g" cx="71.15" cy="106.3" r="52" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FF5A1F"/></radialGradient></defs><rect width="128" height="128" fill="url(#g)"/>',
);
const grid = layer(
  '<path d="M8 0V128M0 8H128" stroke="#AEB4BE" stroke-opacity="0.45" stroke-width="0.25"/>',
);

describe("androidIconFill", () => {
  it("reads an Icon Composer solid fill as a hex colour", () => {
    expect(
      androidIconFill(JSON.stringify({ fill: { solid: "srgb:0.13725,0.10980,0.16863,1.00000" } })),
    ).toBe("#231c2b");
  });
});

describe("androidIconSvgs", () => {
  const prod = androidIconSvgs({ fill: "#231c2b", caret, tip });

  it("places the 128-point iOS canvas on the 72dp Android shows of 108dp", () => {
    expect(prod.foreground).toContain('viewBox="-32 -32 192 192"');
    expect(prod.foreground).toContain('fill="#AEB4BE"');
    expect(prod.foreground).toContain('fill="#FF5A1F"');
    expect(prod.foreground).not.toContain("#231c2b");
  });

  it("draws the monochrome and notification marks in one colour", () => {
    for (const svg of [prod.monochrome, prod.notification]) {
      expect(svg).not.toMatch(/fill="#(?!FFFFFF)/);
      expect(svg).toContain("71.15,95.29");
    }
  });

  it("runs backgrounds full bleed", () => {
    expect(prod.background).toContain(
      '<rect x="-32" y="-32" width="192" height="192" fill="#231c2b"/>',
    );
  });

  it("extends the nightly glow and the dev grid past the iOS canvas", () => {
    const nightly = androidIconSvgs({ fill: "#16111c", caret, tip, glow });
    expect(nightly.background).toContain(
      '<rect x="-32" y="-32" width="192" height="192" fill="url(#g)"/>',
    );
    expect(nightly.background).toContain("<defs>");
    const dev = androidIconSvgs({ fill: "#f4f4f6", caret, tip, grid });
    expect(dev.background).toContain("M-32 -32V160");
    expect(dev.background).toContain("M-32 152H160");
    expect(dev.background).toContain('stroke="#AEB4BE" stroke-opacity="0.45" stroke-width="0.25"');
  });
});
