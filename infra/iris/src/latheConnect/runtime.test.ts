import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as ApnsDeliveryQueue from "../../../relay/src/agentActivity/ApnsDeliveryQueue.ts";
import * as RelayDb from "../../../relay/src/db.ts";
import * as ManagedEndpointProvider from "../../../relay/src/environments/ManagedEndpointProvider.ts";
import { makePgliteRelayDb } from "../../../relay/src/persistence/pgliteTestDb.ts";
import { makeLatheConnectRuntime } from "./runtime.ts";

const unreachable = (what: string) => () => Effect.die(`${what} is not reachable in this test`);

// Upstream's PGlite shim makes builders yieldable; relay services also `.pipe` them like the
// Effect builders of drizzle-orm/effect-postgres, so this wrapper adds that.
const pipeable = (value: object): unknown =>
  new Proxy(value, {
    get(target, key) {
      const isBuilder = typeof (target as { then?: unknown }).then === "function";
      if (isBuilder && key === "pipe") {
        return (...fns: Array<(self: unknown) => unknown>) =>
          fns.reduce<unknown>(
            (acc, fn) => fn(acc),
            Effect.promise(() => target as PromiseLike<unknown>),
          );
      }
      if (isBuilder && key === Symbol.iterator) {
        return () => Effect.promise(() => target as PromiseLike<unknown>)[Symbol.iterator]();
      }
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      return (...args: Array<unknown>) => {
        const result: unknown = member.apply(target, args);
        return typeof result === "object" && result !== null ? pipeable(result) : result;
      };
    },
  });

const makeApp = Effect.gen(function* () {
  const pglite = yield* makePgliteRelayDb;
  const db = pipeable(pglite.db) as RelayDb.RelayDb["Service"];
  const runtime = makeLatheConnectRuntime({
    db,
    settings: Effect.succeed({
      relayIssuer: "https://relay-test.lathe.codes",
      apns: null,
      clerkSecretKey: Redacted.make("sk_test_unused"),
      clerkPublishableKey: "pk_test_unused",
      clerkJwtAudience: "lathe-connect",
      apnsDeliveryJobSigningSecret: Redacted.make("unused"),
      cloudMintPrivateKey: Redacted.make("unused"),
      cloudMintPublicKey: "unused",
      managedEndpointBaseDomain: "lathe.codes",
      managedEndpointNamespace: "test",
    }),
    accountEmail: { from: "noreply@mail.lathe.codes", send: () => Effect.void },
    hookInbox: {
      hold: unreachable("HookInbox.hold"),
      wake: unreachable("HookInbox.wake"),
      clear: unreachable("HookInbox.clear"),
    },
    managedEndpointProvider: ManagedEndpointProvider.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ManagedEndpointProvider.layerTunnelClient({
            get: unreachable("tunnels.get"),
            list: unreachable("tunnels.list"),
            create: unreachable("tunnels.create"),
            putConfiguration: unreachable("tunnels.putConfiguration"),
            getConfiguration: unreachable("tunnels.getConfiguration"),
            getToken: unreachable("tunnels.getToken"),
            delete: unreachable("tunnels.delete"),
            disconnect: unreachable("tunnels.disconnect"),
          }),
          ManagedEndpointProvider.layerDnsClient({
            listRecords: unreachable("dns.listRecords"),
            createRecord: unreachable("dns.createRecord"),
            updateRecord: unreachable("dns.updateRecord"),
            deleteRecord: unreachable("dns.deleteRecord"),
          }),
        ),
      ),
    ),
    apnsDeliveryQueue: ApnsDeliveryQueue.layer.pipe(
      Layer.provide(
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: unreachable("ApnsDeliveryQueueSender.send"),
        }),
      ),
    ),
    fcmDeliveryQueueSender: { send: unreachable("FcmDeliveryQueueSender.send") },
    allow: {
      hook: () => Effect.succeed(true),
      hookEndpoint: () => Effect.succeed(true),
      hostRequestCreate: () => Effect.succeed(true),
      agentActivityPublish: () => Effect.succeed(true),
    },
  });
  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        runtime.layerHttp.pipe(
          Layer.provide(Layer.mergeAll(HttpServer.layerServices, FetchHttpClient.layer)),
        ),
        { disableLogger: true },
      ),
    ),
    (app) => Effect.promise(() => app.dispose()),
  );
});

type App = Effect.Success<typeof makeApp>;

const send = (app: App, path: string, init?: RequestInit) =>
  Effect.promise(() =>
    // Handlers resolve their services from the build context, as in the Worker.
    app.handler(
      new Request(`https://relay-test.lathe.codes${path}`, init),
      Context.empty() as never,
    ),
  );

describe("Lathe Connect runtime", () => {
  it.effect("serves upstream's relay health check from its database", () =>
    Effect.gen(function* () {
      const app = yield* makeApp;
      const response = yield* send(app, "/health");
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toEqual({ ok: true, service: "relay" });
    }).pipe(Effect.scoped),
  );

  it.effect("guards client routes with the relay's Clerk authentication", () =>
    Effect.gen(function* () {
      const app = yield* makeApp;
      const response = yield* send(app, "/v1/environments");
      expect(response.status).toBe(401);
    }).pipe(Effect.scoped),
  );

  it.effect("accepts and drops mobile telemetry instead of forwarding it", () =>
    Effect.gen(function* () {
      const app = yield* makeApp;
      const response = yield* send(
        app,
        "/v1/mobile/observe/00000000-0000-4000-8000-000000000000/v1/traces",
        { method: "POST", body: "{}" },
      );
      expect(response.status).toBe(204);
    }).pipe(Effect.scoped),
  );
});
