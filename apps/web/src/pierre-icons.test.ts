import { assert, describe, it } from "vite-plus/test";

import { LATHE_PIERRE_ICONS } from "./pierre-icons";

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(LATHE_PIERRE_ICONS.byFileName),
        ...Object.values(LATHE_PIERRE_ICONS.byFileExtension),
      ].filter((name) => name.startsWith("lathe-")),
    );
    for (const iconName of customIconNames) {
      assert.include(LATHE_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
    }
  });
});
