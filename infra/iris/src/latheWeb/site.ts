/** The repo's `scripts/` installers, published at the root of lathe.codes. */
export const LATHE_INSTALL_SCRIPTS = ["install.sh", "install.ps1"] as const;

// curl | sh and irm | iex need plain text, and a short cache so a fixed installer ships quickly.
export const latheSiteHeaders = () =>
  [
    "/install.sh",
    "  Content-Type: text/x-shellscript; charset=utf-8",
    "  Cache-Control: public, max-age=300",
    "/install.ps1",
    "  Content-Type: text/plain; charset=utf-8",
    "  Cache-Control: public, max-age=300",
    "",
  ].join("\n");
