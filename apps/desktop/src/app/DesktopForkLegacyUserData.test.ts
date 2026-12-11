import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { FORK_IDENTITY } from "@lathe/shared/forkIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import * as DesktopUserData from "./DesktopUserData.ts";

it.layer(NodeServices.layer)("legacy fork user data", (it) => {
  it.effect("keeps the legacy Windows profile and its state, so its keys need no copy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "lathe-pre-ready-fs-" });
      const legacy = FORK_IDENTITY.desktop.production.legacyUserDataDirName;
      yield* fileSystem.makeDirectory(path.join(root, legacy));
      yield* fileSystem.writeFileString(path.join(root, legacy, "Local State"), "keys");

      const userData = yield* DesktopUserData.resolveUserDataPath({
        appDataDirectory: root,
        isDevelopment: false,
        platform: "win32",
      }).pipe(Effect.provide(DesktopPreReadyFileSystem.layer));

      assert.equal(userData, path.join(root, legacy));
      assert.equal(yield* fileSystem.readFileString(path.join(userData, "Local State")), "keys");
    }),
  );
});
