import { expect, it, vi } from "vite-plus/test";

import { resolveDiffThemeName } from "./diffRendering";
import { READABLE_LIGHT_THEME_NAME } from "./readableSyntaxTheme";
import { getSyntaxHighlighterPromise } from "./syntaxHighlighting";
import { resolveSyntaxThemeName } from "./syntaxThemes";

vi.mock(import("../themePalette"), async (original) => ({
  ...(await original()),
  getAppliedThemeSyntax: (appearance) =>
    appearance === "dark"
      ? { keyword: { color: "#ff00ff" }, foreground: { color: "#aabbcc" } }
      : undefined,
}));

it("keeps a chosen syntax theme over the applied theme's syntax colors", () => {
  expect(resolveDiffThemeName("dark", "graphite")).toBe(resolveSyntaxThemeName("dark", "graphite"));
});

it("caches each language per theme", async () => {
  const light = READABLE_LIGHT_THEME_NAME;
  const dark = resolveSyntaxThemeName("dark", "pierre");
  const lightHighlighter = getSyntaxHighlighterPromise("typescript", light);
  expect(getSyntaxHighlighterPromise("typescript", light)).toBe(lightHighlighter);
  const darkHighlighter = getSyntaxHighlighterPromise("typescript", dark);
  expect(darkHighlighter).not.toBe(lightHighlighter);
  await Promise.all([lightHighlighter, darkHighlighter]);
});
