import { ProviderDriverKind, ProviderInstanceId } from "@lathe/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MOBILE, MOBILE_LATHE_HOME } from "../e2e.config.ts";
import { FORK_MOBILE_DEV_CLIENT } from "../lib/forkMobileClient.ts";
import { IOS, test } from "./lathe-mobile.ts";
import { rpcClient, runPromise } from "./lathe.ts";

test("Mobile Usage formats costs in German", IOS, async ({ lathe, app, screen, device }) => {
  const project = await lathe.project("demo");
  await runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sessionDir = path.join(MOBILE_LATHE_HOME, "pi-history");
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      yield* fs.makeDirectory(sessionDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sessionDir, "session.jsonl"),
        [
          { type: "session", version: 3, id: "demo", timestamp, cwd: project },
          {
            type: "message",
            id: "reply",
            parentId: null,
            timestamp,
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              usage: { input: 42, cost: { total: 0.02 } },
            },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n",
      );
      const client = yield* rpcClient(MOBILE_LATHE_HOME, `http://127.0.0.1:${MOBILE.serverPort}`);
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("pi"),
          instance: {
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            usageAccess: "allowed",
            config: { binaryPath: path.join(MOBILE_LATHE_HOME, "bin", "no-model") },
            environment: [
              { name: "PI_CODING_AGENT_SESSION_DIR", value: sessionDir, sensitive: false },
            ],
          },
        },
      });
    }).pipe(Effect.scoped),
  );

  await app.clearState().catch(() => {});
  await lathe.open();
  await screen.getByText("demo", { exact: false }).first().waitFor({ timeout: 120_000 });
  await device.openLink(`${FORK_MOBILE_DEV_CLIENT.scheme}://settings/language`, {
    app: FORK_MOBILE_DEV_CLIENT.appId,
  });
  await device.alert("accept").catch(() => {});
  await screen.getByLabel("Deutsch", { exact: true }).tap();
  await screen.getByText("Sprache", { exact: true }).first().waitFor();
  await device.openLink(`${FORK_MOBILE_DEV_CLIENT.scheme}://settings/usage?tab=usage`, {
    app: FORK_MOBILE_DEV_CLIENT.appId,
  });
  await device.alert("accept").catch(() => {});
  const cost = screen.getByText(/^(?:\$0\.02|0,02\s?\$)\*$/);
  await cost.waitFor();
  await app.screenshot("german-usage-cost");
  await expect(cost).toHaveText(/^0,02\s?\$\*$/);
});
