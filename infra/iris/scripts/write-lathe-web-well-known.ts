#!/usr/bin/env node
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- build step run directly under Node by the LatheWeb stack. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { latheWellKnownFiles } from "../src/latheWeb/wellKnown.ts";

const outdir = process.argv[2];
if (!outdir) {
  console.error("usage: write-lathe-web-well-known.ts <web build dir>");
  process.exit(1);
}
for (const [path, contents] of Object.entries(latheWellKnownFiles())) {
  const target = NodePath.join(outdir, path);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, contents);
}
