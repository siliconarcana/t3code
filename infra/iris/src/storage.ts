import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

import { irisResourceNameForStage } from "./deploymentConfig.ts";

export const IrisBackupsBucket = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  return yield* Cloudflare.R2.Bucket("IrisBackupsBucket", {
    name: irisResourceNameForStage("iris-backups", stage),
    forceDestroy: stage !== "prod",
  });
});
