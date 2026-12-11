import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

const { emptyImage, getSystemLocaleMock, getUserDefaultMock, setDockIconMock } = vi.hoisted(() => ({
  emptyImage: { isEmpty: () => true },
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
  setDockIconMock: vi.fn(),
}));

vi.mock("electron", () => ({
  nativeImage: {
    createEmpty: () => emptyImage,
  },
  app: {
    dock: {
      setIcon: setDockIconMock,
    },
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  // Fork: the stage artwork edition resets the dock icon.
  it.effect("resets the dock icon with an empty image", () =>
    Effect.gen(function* () {
      setDockIconMock.mockClear();
      const electronApp = yield* ElectronApp.ElectronApp;
      yield* electronApp.resetDockIcon;

      assert.deepEqual(setDockIconMock.mock.calls, [[emptyImage]]);
    }).pipe(Effect.provide(ElectronApp.layer)),
  );
});
