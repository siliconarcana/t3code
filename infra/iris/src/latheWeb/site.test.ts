import { describe, expect, it } from "@effect/vitest";

import { LATHE_INSTALL_SCRIPTS, latheSiteHeaders } from "./site.ts";

describe("lathe.codes site", () => {
  it("serves the repo's installers as plain text that curl | sh and irm | iex can run", () => {
    expect(LATHE_INSTALL_SCRIPTS).toEqual(["install.sh", "install.ps1"]);
    expect(latheSiteHeaders()).toBe(
      [
        "/install.sh",
        "  Content-Type: text/x-shellscript; charset=utf-8",
        "  Cache-Control: public, max-age=300",
        "/install.ps1",
        "  Content-Type: text/plain; charset=utf-8",
        "  Cache-Control: public, max-age=300",
        "",
      ].join("\n"),
    );
  });
});
