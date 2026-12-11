import { describe, expect, it } from "vite-plus/test";

import { FORK_MOBILE_DEV_CLIENT, FORK_MOBILE_PRODUCTION_CLIENT } from "./forkMobileClient.ts";

describe("fork mobile clients", () => {
  it("launches the Lathe dev build that APP_VARIANT=development prebuilds", () => {
    expect(FORK_MOBILE_DEV_CLIENT).toEqual({
      appId: "us.ainslies.lathe.dev",
      scheme: "lathe-mobile-dev",
      xcodeName: "LatheDev",
    });
  });

  it("names the production build the showcase captures", () => {
    expect(FORK_MOBILE_PRODUCTION_CLIENT).toEqual({
      appId: "us.ainslies.lathe",
      scheme: "lathe-mobile",
      xcodeName: "Lathe",
    });
  });
});
