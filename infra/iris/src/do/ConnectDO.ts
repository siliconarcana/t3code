import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type { ConnectedEnvironmentView } from "@lathe/iris-contract/connect";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

import * as ConnectStore from "./ConnectStore.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class ConnectDO extends Cloudflare.DurableObject<
  ConnectDO,
  {
    readonly upsertEnvironmentLink: (input: ConnectStore.EnvironmentLinkInput) => Call<void>;
    readonly revokeEnvironmentLink: (
      userId: string,
      environmentId: string,
      revokedAt: number,
    ) => Call<boolean>;
    readonly listEnvironments: (userId: string) => Call<ReadonlyArray<ConnectedEnvironmentView>>;
    readonly recordDpopProof: (params: {
      readonly thumbprint: string;
      readonly jti: string;
      readonly iat: number;
      readonly expiresAt: number;
    }) => Call<boolean>;
    readonly upsertMobileDevice: (device: ConnectStore.MobileDeviceInput) => Call<void>;
  }
>()("ConnectDO") {}

export const layer = ConnectDO.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(ConnectStore.migrate);

      const onlineEnvironments = new Set<string>();

      return {
        upsertEnvironmentLink: Effect.fn("ConnectDO.upsertEnvironmentLink")(function* (
          input: ConnectStore.EnvironmentLinkInput,
        ) {
          yield* run(ConnectStore.upsertEnvironmentLink(input));
        }),
        revokeEnvironmentLink: Effect.fn("ConnectDO.revokeEnvironmentLink")(function* (
          userId: string,
          environmentId: string,
          revokedAt: number,
        ) {
          onlineEnvironments.delete(environmentId);
          return yield* run(ConnectStore.revokeEnvironmentLink(userId, environmentId, revokedAt));
        }),
        listEnvironments: Effect.fn("ConnectDO.listEnvironments")(function* (userId: string) {
          return yield* run(ConnectStore.listEnvironments(userId, onlineEnvironments));
        }),
        recordDpopProof: Effect.fn("ConnectDO.recordDpopProof")(function* (params: {
          readonly thumbprint: string;
          readonly jti: string;
          readonly iat: number;
          readonly expiresAt: number;
        }) {
          return yield* run(ConnectStore.recordDpopProof(params));
        }),
        upsertMobileDevice: Effect.fn("ConnectDO.upsertMobileDevice")(function* (
          device: ConnectStore.MobileDeviceInput,
        ) {
          yield* run(ConnectStore.upsertMobileDevice(device));
        }),
      };
    });
  }),
);
