import { describe, expect, it } from "@effect/vitest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { KeycloakAuth, keycloakJwksUrl, makeKeycloakAuthLayer } from "./keycloak.ts";

const cryptoLayer = Layer.mergeAll(Mac.layerWebCrypto, Signature.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
);
const ISSUER = "https://auth.ainslies.us/realms/ainslies";
const NOW_MS = 1_765_465_200_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);

const SignedClaims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  aud: Schema.String,
  exp: Schema.Finite,
  preferred_username: Schema.String,
  realm_access: Schema.Struct({
    roles: Schema.Array(Schema.String),
  }),
});

describe("@lathe/iris Keycloak OIDC auth", () => {
  it("derives standard Keycloak OIDC JWKS URL from issuer", () => {
    expect(keycloakJwksUrl(`${ISSUER}/`)).toBe(
      "https://auth.ainslies.us/realms/ainslies/protocol/openid-connect/certs",
    );
  });

  it.effect(
    "verifies valid Keycloak JWTs and enforces issuer, audience, expiry, and realm role",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const pair = yield* Jwk.generateKeyPair({ algorithm: "ES256", kid: "kc-key-1" });
        const signingKey = yield* Jwk.importPrivate(pair.privateKey, "ES256");
        const authLayer = makeKeycloakAuthLayer({
          issuer: ISSUER,
          audience: "iris",
          requiredRole: "iris-operator",
        }).pipe(
          Layer.provide(Jwks.layerLocal({ keys: [pair.publicKey] })),
          Layer.provide(cryptoLayer),
        );

        const validToken = yield* Jwt.sign(
          SignedClaims,
          {
            iss: ISSUER,
            sub: "user-james",
            aud: "iris",
            exp: NOW_SEC + 300,
            preferred_username: "james",
            realm_access: { roles: ["iris-operator"] },
          },
          signingKey,
          { kid: "kc-key-1" },
        );

        const principal = yield* Effect.gen(function* () {
          const auth = yield* KeycloakAuth;
          return yield* auth.verifyAuthorizationHeader(`Bearer ${Redacted.value(validToken)}`);
        }).pipe(Effect.provide(authLayer));

        expect(principal.subject).toBe("user-james");
        expect(principal.identity).toBe("james");
        expect(principal.roles).toContain("iris-operator");

        const wrongRoleToken = yield* Jwt.sign(
          SignedClaims,
          {
            iss: ISSUER,
            sub: "user-guest",
            aud: "iris",
            exp: NOW_SEC + 300,
            preferred_username: "guest",
            realm_access: { roles: ["viewer"] },
          },
          signingKey,
          { kid: "kc-key-1" },
        );

        const roleErr = yield* Effect.flip(
          Effect.gen(function* () {
            const auth = yield* KeycloakAuth;
            return yield* auth.verifyBearerToken(Redacted.value(wrongRoleToken));
          }).pipe(Effect.provide(authLayer)),
        );
        expect(roleErr.reason).toBe("missing_role");

        const expiredToken = yield* Jwt.sign(
          SignedClaims,
          {
            iss: ISSUER,
            sub: "user-james",
            aud: "iris",
            exp: NOW_SEC - 120,
            preferred_username: "james",
            realm_access: { roles: ["iris-operator"] },
          },
          signingKey,
          { kid: "kc-key-1" },
        );

        const expErr = yield* Effect.flip(
          Effect.gen(function* () {
            const auth = yield* KeycloakAuth;
            return yield* auth.verifyBearerToken(Redacted.value(expiredToken));
          }).pipe(Effect.provide(authLayer)),
        );
        expect(expErr.reason).toBe("invalid_token");
      }).pipe(Effect.provide(cryptoLayer)),
  );
});
