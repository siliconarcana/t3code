import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@lathe/shared/HostProcess";
import * as Effect from "effect/Effect";

import { withVendorCliInstallPath } from "./instanceEnvironment.ts";

// The desktop patches process.env with the login shell's PATH after the server starts.
describe("withVendorCliInstallPath on a live environment", () => {
  it.effect("reads PATH and other values that change after vendor folders are added", () =>
    Effect.gen(function* () {
      const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      const environment = yield* withVendorCliInstallPath(baseEnv);

      baseEnv.PATH = "/usr/bin:/opt/homebrew/bin";
      baseEnv.HOMEBREW_PREFIX = "/opt/homebrew";

      expect({ ...environment }).toEqual({
        PATH: "/usr/bin:/opt/homebrew/bin:/home/ada/.local/bin",
        HOMEBREW_PREFIX: "/opt/homebrew",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("stops adding a vendor folder once the live PATH has it", () =>
    Effect.gen(function* () {
      const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      const environment = yield* withVendorCliInstallPath(baseEnv);

      baseEnv.PATH = "/home/ada/.local/bin:/usr/bin";

      expect(environment.PATH).toBe("/home/ada/.local/bin:/usr/bin");
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );
});
