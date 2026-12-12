import { describe, expect, it } from "@effect/vitest";

import { latheAppleAppSiteAssociation, latheWellKnownFiles } from "./wellKnown.ts";

describe("Lathe hosted app well-known files", () => {
  it("links thread URLs to every Lathe mobile variant under James's team", () => {
    expect(latheAppleAppSiteAssociation()).toEqual({
      applinks: {
        details: [
          {
            appIDs: [
              "3U3UBDKJSF.us.ainslies.lathe",
              "3U3UBDKJSF.us.ainslies.lathe.preview",
              "3U3UBDKJSF.us.ainslies.lathe.dev",
            ],
            components: [{ "/": "/threads/*" }],
          },
        ],
      },
    });
  });

  it("replaces upstream's files and serves the extensionless one as JSON", () => {
    const files = latheWellKnownFiles();
    expect(Object.keys(files).toSorted()).toEqual([
      ".well-known/apple-app-site-association",
      ".well-known/apple-app-site-association.json",
      ".well-known/assetlinks.json",
      "_headers",
    ]);
    expect(JSON.parse(files[".well-known/assetlinks.json"])).toEqual([]);
    expect(files["_headers"]).toContain(
      "/.well-known/apple-app-site-association\n  Content-Type: application/json",
    );
    expect(files[".well-known/apple-app-site-association"]).not.toContain("t3tools");
  });
});
