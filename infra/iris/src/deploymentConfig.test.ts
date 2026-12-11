import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  irisPublicDomainForStage,
  irisResourceNameForStage,
  irisStageSlug,
} from "./deploymentConfig.ts";

describe("@lathe/iris deploymentConfig", () => {
  it.effect("resolves prod and staging domains on ainslies.us", () =>
    Effect.gen(function* () {
      expect(yield* irisPublicDomainForStage("prod")).toBe("iris.ainslies.us");
      expect(yield* irisPublicDomainForStage("staging")).toBe("iris-staging.ainslies.us");
      expect(yield* irisPublicDomainForStage("dev/james")).toBe("iris-dev-james.ainslies.us");
    }),
  );

  it.effect("fails when a stage produces an overlong DNS label", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(irisPublicDomainForStage("a".repeat(70)));
      expect(error._tag).toBe("IrisPublicDomainLabelTooLongError");
    }),
  );

  it("normalizes resource names and stage slugs", () => {
    expect(irisStageSlug("Staging_01")).toBe("staging-01");
    expect(irisResourceNameForStage("iris-backups", "prod")).toBe("iris-backups");
    expect(irisResourceNameForStage("iris-backups", "staging")).toBe("iris-backups-staging");
  });
});
