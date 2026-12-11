import type { SourceControlProviderKind } from "@lathe/contracts";
import type {
  SourceControlDriver,
  SourceControlDriverInstance,
} from "@lathe/source-control-core/server/driver";
import * as SourceControlRateLimit from "@lathe/source-control-core/server/SourceControlRateLimit";
import * as FeatureFlags from "@lathe/shared/FeatureFlags";
// Fork: roadmap.
import * as GitHubIssueApi from "@lathe/source-control-github/server/GitHubIssueApi";
import * as GitHubRest from "@lathe/source-control-github/server/GitHubRest";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

/** Every host's driver, built on first use. Everything that reads a host reads it here. */
export class SourceControlDrivers extends Context.Service<
  SourceControlDrivers,
  {
    /** In the shared registry's order, which is the order hosts are listed and probed in. */
    readonly kinds: ReadonlyArray<SourceControlProviderKind>;
    /** Null for a kind this server has no driver for. */
    readonly get: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<SourceControlDriverInstance | null>;
    /** The instances built so far, in `kinds` order. */
    readonly loaded: () => ReadonlyArray<SourceControlDriverInstance>;
  }
>()("lathe/sourceControl/builtInDrivers/SourceControlDrivers") {}

/** @public */
export function fromInstances(
  instances: ReadonlyArray<SourceControlDriverInstance>,
): SourceControlDrivers["Service"] {
  const byKind = new Map(instances.map((instance) => [instance.sourceControl.kind, instance]));
  return {
    kinds: [...byKind.keys()],
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    loaded: () => instances,
  };
}

type DriverImport = () => Promise<{ readonly driver: SourceControlDriver }>;

// Each driver is a large module graph, and most servers only ever talk to one host.
const DRIVERS: Readonly<Record<string, DriverImport>> = {
  github: () => import("@lathe/source-control-github/server/driver"),
  "cursor-origin": () => import("@lathe/source-control-cursor-origin/server/driver"),
  gitlab: () => import("@lathe/source-control-gitlab/server/driver"),
  gitcafe: () => import("@lathe/source-control-gitcafe/server/driver"),
  "tanstack-source": () => import("@lathe/source-control-tanstack-source/server/driver"),
  forgejo: () => import("@lathe/source-control-forgejo/server/driver"),
  bitbucket: () => import("@lathe/source-control-bitbucket/server/driver"),
  "azure-devops": () => import("@lathe/source-control-azure-devops/server/driver"),
};

/** Drivers offered only while their feature flag is on. */
const FLAGGED_DRIVERS: Readonly<Record<string, "tanstackSource">> = {
  "tanstack-source": "tanstackSource",
};

/** @public */
export const make = Effect.gen(function* () {
  const flags = yield* FeatureFlags.FeatureFlags;
  const serverScope = yield* Effect.scope;
  const loaded = new Map<SourceControlProviderKind, SourceControlDriverInstance>();

  const build = Effect.fn("SourceControlDrivers.build")(function* (
    kind: SourceControlProviderKind,
    load: DriverImport,
  ) {
    const { driver } = yield* Effect.promise(load);
    // A driver's state lives as long as the server, but an abandoned build leaves nothing behind.
    const scope = yield* Scope.fork(serverScope);
    const instance = yield* driver.make.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    loaded.set(kind, instance);
    return instance;
  });
  const builds = yield* Cache.makeWith(
    (driver: { readonly kind: SourceControlProviderKind; readonly load: DriverImport }) =>
      build(driver.kind, driver.load),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import or build is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const drivers = new Map(
    sourceControlDefinitions.definitions.flatMap(({ kind }) => {
      const load = DRIVERS[kind];
      const flag = FLAGGED_DRIVERS[kind];
      return load === undefined || (flag !== undefined && !flags[flag])
        ? []
        : [[kind, { kind, load }] as const];
    }),
  );
  const kinds = [...drivers.keys()];

  return SourceControlDrivers.of({
    kinds,
    get: Effect.fn("SourceControlDrivers.get")(function* (kind) {
      const driver = drivers.get(kind);
      return driver === undefined ? null : yield* Cache.get(builds, driver);
    }),
    loaded: () => kinds.flatMap((kind) => loaded.get(kind) ?? []),
  });
});

export const layer = Layer.merge(
  Layer.effect(SourceControlDrivers, make),
  // Fork: roadmap. The GitHub driver keeps its request stack private, so issue reads build their
  // own. They still share the server's rate-limit pause, but keep a separate quota reserve.
  GitHubIssueApi.layer.pipe(Layer.provide(GitHubRest.layerWithDependencies)),
).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
  Layer.provideMerge(SourceControlRateLimit.layer),
);
