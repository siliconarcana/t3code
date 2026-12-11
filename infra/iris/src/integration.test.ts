import type * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import { createEgressServer } from "@lathe/iris-egress";
import {
  CredentialCryptoLayer,
  decryptCredential,
  parseCredentialKey,
} from "@lathe/iris-core/crypto";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import * as NodeSqliteClient from "@lathe/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import {
  exportGatewaySnapshot,
  importLegacyGatewayState,
  restoreGatewaySnapshot,
} from "./backup/index.ts";
import * as GatewayStore from "./do/GatewayStore.ts";
import * as LogStore from "./do/LogStore.ts";
import { makeEgressTransportLayer } from "./egress/EgressTransportLive.ts";
import { refreshAnthropicToken } from "./oauth/anthropic.ts";
import {
  handleAnthropicMessages,
  type GatewayLeaseCoordinator,
  type LogRecorder,
} from "./proxy/index.ts";

const TEST_KEK_HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const TEST_EGRESS_SECRET = "iris-integration-test-shared-secret";

describe("Iris v2 end-to-end integration", () => {
  it.effect(
    "routes signed egress traffic through @lathe/iris-egress, refreshes OAuth, and logs spend atomically",
    () =>
      Effect.gen(function* () {
        const upstreamCalls: Array<{ readonly url: string; readonly auth: string | null }> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const srv = createEgressServer({
              secret: TEST_EGRESS_SECRET,
              now: () => 0,
              fetcher: async (input, init) => {
                const headers = new Headers(init.headers);
                upstreamCalls.push({ url: input, auth: headers.get("authorization") });

                if (input === "https://platform.claude.com/v1/oauth/token") {
                  return new Response(
                    JSON.stringify({
                      access_token: "sk-ant-oat01-fresh-token",
                      refresh_token: "sk-ant-ort01-rotated-refresh",
                      expires_in: 3600,
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  );
                }

                if (input === "https://api.anthropic.com/v1/messages") {
                  return new Response(
                    JSON.stringify({
                      id: "msg_integration_1",
                      type: "message",
                      role: "assistant",
                      model: "claude-sonnet-4-5",
                      content: [{ type: "text", text: "ok" }],
                      stop_reason: "end_turn",
                      usage: { input_tokens: 120, output_tokens: 45 },
                    }),
                    {
                      status: 200,
                      headers: {
                        "content-type": "application/json",
                        "anthropic-ratelimit-unified-5h-utilization": "0.18",
                        "anthropic-ratelimit-unified-5h-reset": "1800000000",
                      },
                    },
                  );
                }

                return new Response("not found", { status: 404 });
              },
            });
            await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
            return srv;
          }),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );

        const address = server.address() as NodeNet.AddressInfo;
        const shimOrigin = `http://127.0.0.1:${address.port}`;

        const layerMac = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
        const layer = Layer.mergeAll(
          NodeSqliteClient.layer({ filename: ":memory:" }),
          CredentialCryptoLayer,
          Digest.layerWebCrypto,
          makeEgressTransportLayer({
            flyShimOrigin: shimOrigin,
            sharedSecret: Redacted.make(TEST_EGRESS_SECRET),
            resolveMode: () => Effect.succeed("fly-relay"),
          }).pipe(Layer.provide(layerMac)),
        );

        const result = yield* Effect.gen(function* () {
          yield* GatewayStore.migrate;
          yield* LogStore.migrate;

          const kek = yield* parseCredentialKey(Redacted.make(TEST_KEK_HEX));
          const imported = yield* importLegacyGatewayState({
            configJson: JSON.stringify({
              accounts: [
                {
                  name: "claude-main",
                  type: "oauth",
                  provider: "anthropic",
                  priority: 1,
                  accessToken: "sk-ant-oat01-stale",
                  refreshToken: "sk-ant-ort01-initial",
                },
              ],
              modelRoutes: [
                {
                  from: "claude-sonnet-alias",
                  to: "claude-sonnet-4-5",
                  provider: "anthropic",
                },
              ],
            }),
            encryptionKey: kek,
            keyVersion: 1,
          });
          expect(imported.accountsImported).toBe(1);
          expect(imported.routesImported).toBe(1);

          const backup = yield* exportGatewaySnapshot();
          expect(backup.manifest.accountCount).toBe(1);
          expect(backup.manifest.routeCount).toBe(1);

          const restored = yield* restoreGatewaySnapshot(backup.bytes);
          expect(restored.accountCount).toBe(1);
          expect(restored.credentialCount).toBe(1);

          const accounts = yield* GatewayStore.listAccounts;
          const acct = accounts[0]!;
          const storedCred = yield* GatewayStore.getCredential(acct.id);
          expect(storedCred).toBeDefined();
          const decrypted = yield* decryptCredential({
            accountId: acct.id,
            envelope: {
              keyVersion: storedCred!.keyVersion,
              iv: Base64.encode(storedCred!.iv),
              ciphertext: Base64.encode(storedCred!.cipherBlob),
            },
            keys: { 1: kek },
          });
          expect(Redacted.value(decrypted)).toContain("sk-ant-ort01-initial");

          const refreshed = yield* refreshAnthropicToken("sk-ant-ort01-initial");
          expect(refreshed.accessToken).toBe("sk-ant-oat01-fresh-token");
          expect(refreshed.refreshToken).toBe("sk-ant-ort01-rotated-refresh");

          const coordinator: GatewayLeaseCoordinator = {
            acquire: () =>
              Effect.succeed({
                leaseId: "lease_int_1",
                credential: {
                  accountId: acct.id,
                  accountName: acct.name,
                  provider: "anthropic",
                  accountType: "oauth",
                  accessToken: refreshed.accessToken,
                },
              }),
            failAndReacquire: () => Effect.die("unexpected failover"),
            complete: () => Effect.void,
          };

          const logEntries: Array<LogStore.RequestLogInput> = [];
          const logRecorder: LogRecorder = {
            appendRequest: (entry) =>
              Effect.sync(() => {
                logEntries.push(entry);
              }),
          };

          const transport = yield* EgressTransport;
          const req = new Request("https://iris.ainslies.us/v1/messages", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: "claude-sonnet-4-5",
              max_tokens: 64,
              messages: [{ role: "user", content: "hi" }],
            }),
          });

          const handled = yield* handleAnthropicMessages(req, {
            coordinator,
            logRecorder,
            identity: "hephaestus",
          }).pipe(Effect.provideService(EgressTransport, transport));

          expect(handled.response.status).toBe(200);
          const bodyText = yield* Effect.promise(() => handled.response.text());
          expect(bodyText).toContain("msg_integration_1");
          yield* handled.onComplete;

          for (const entry of logEntries) {
            yield* LogStore.appendRequest(entry);
          }
          const count = yield* LogStore.countRequests;
          const recent = yield* LogStore.listRecentRequests({ limit: 5 });
          return { count, recent };
        }).pipe(Effect.provide(layer));

        expect(result.count).toBe(1);
        expect(result.recent[0]?.model).toBe("claude-sonnet-4-5");
        expect(result.recent[0]?.inputTokens).toBe(120);
        expect(result.recent[0]?.outputTokens).toBe(45);
        expect(upstreamCalls.map((c) => c.url)).toEqual([
          "https://platform.claude.com/v1/oauth/token",
          "https://api.anthropic.com/v1/messages",
        ]);
        expect(upstreamCalls[1]?.auth).toBe("Bearer sk-ant-oat01-fresh-token");
      }).pipe(Effect.scoped),
  );
});
