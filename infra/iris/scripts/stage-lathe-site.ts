#!/usr/bin/env node
/* oxlint-disable effecttsgo/node-builtin-import -- build step run directly under Node by the LatheWeb stack. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { LATHE_INSTALL_SCRIPTS, latheSiteHeaders } from "../src/latheWeb/site.ts";

const irisDir = NodePath.dirname(import.meta.dirname);
const outdir = NodePath.join(irisDir, "dist", "site");
NodeFS.rmSync(outdir, { recursive: true, force: true });
NodeFS.cpSync(NodePath.join(irisDir, "site"), outdir, { recursive: true });
for (const name of LATHE_INSTALL_SCRIPTS) {
  NodeFS.copyFileSync(
    NodePath.join(irisDir, "..", "..", "scripts", name),
    NodePath.join(outdir, name),
  );
}
NodeFS.writeFileSync(NodePath.join(outdir, "_headers"), latheSiteHeaders());
