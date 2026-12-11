import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@lathe/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Jwk from "effect/jose/Jwk";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeKeycloakAuthLayer } from "../auth/keycloak.ts";
import * as ConnectStore from "../do/ConnectStore.ts";
import * as HookInboxStore from "../do/HookInboxStore.ts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  consumeApnsBatch,
  consumeFcmBatch,
  createDpopProof,
  decodeAndValidateApnsJob,
  decodeAndValidateFcmJob,
  deriveManagedEndpointKey,
  type DpopPublicJwk,
  fitFcmData,
  generateEd25519KeyPair,
  isManagedTunnelHostname,
  makeConnectRouter,
  managedTunnelHostname,
  planGenerationLockedReclamation,
  planManagedTunnelAllocation,
  PushDeliveryError,
  type QueueMessage,
  signApnsDeliveryJob,
  signEnvironmentActivityProof,
  signEnvironmentLinkProof,
  signFcmDeliveryJob,
  signMintBootstrapRequest,
  signMintBootstrapResponse,
  validateEndpointUrl,
  validateManagedTunnelOrigin,
  verifyAndConsumeDpopProof,
  verifyDpopProof,
  verifyEnvironmentActivityProof,
  verifyEnvironmentLinkProof,
  verifyMintBootstrapRequest,
  verifyMintBootstrapResponse,
} from "./index.ts";

const NOW_MS = 1_765_465_200_000;
const NOW_SEC = Math.floor(NOW_MS / 1_000);
const IRIS_ISSUER = "https://iris.ainslies.us";
const KC_ISSUER = "https://auth.ainslies.us/realms/ainslies";

const cryptoLayer = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const encodeJsonBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
function jsonBody(value: unknown): string {
  return encodeJsonBody(value);
}

const KeycloakClaims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  aud: Schema.String,
  exp: Schema.Finite,
  preferred_username: Schema.String,
  realm_access: Schema.Struct({
    roles: Schema.Array(Schema.String),
  }),
});

const generateDpopKey = Effect.gen(function* () {
  const pair = yield* Jwk.generateKeyPair({ algorithm: "ES256" });
  const privateKey = yield* Jwk.importPrivate(pair.privateKey, "ES256");
  const ecPublic = pair.publicKey;
  if (ecPublic.kty !== "EC" || ecPublic.crv !== "P-256") {
    throw new Error("Expected P-256 public key");
  }
  const publicJwk: DpopPublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: ecPublic.x,
    y: ecPublic.y,
  };
  const thumbprint = yield* computeDpopJwkThumbprint(publicJwk);
  return { privateKey, publicJwk, thumbprint, rawPrivateJwk: Redacted.value(pair.privateKey) };
});

const withStores = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  TestClock.setTime(NOW_MS).pipe(
    Effect.andThen(ConnectStore.migrate),
    Effect.andThen(HookInboxStore.migrate),
    Effect.andThen(effect),
    Effect.provide(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" }), cryptoLayer)),
  );

const makeSqliteReplayStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    recordDpopProof: (params: {
      readonly thumbprint: string;
      readonly jti: string;
      readonly iat: number;
      readonly expiresAt: number;
    }) =>
      ConnectStore.recordDpopProof(params).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orDie,
      ),
  };
});

describe("@lathe/iris Phase 4 connect subsystem", () => {
  describe("RFC 9449 DPoP ES256 verification", () => {
    it.effect(
      "verifies valid proofs, binds ath, and rejects replay, method/URL mismatch, skew, and tampered signatures",
      () =>
        withStores(
          Effect.gen(function* () {
            const dpopKey = yield* generateDpopKey;
            const accessToken = "eyJ.access.token";
            const targetUrl =
              "https://iris.ainslies.us/connect/environments/env-zeus/connect?foo=1#bar";
            const replayStore = yield* makeSqliteReplayStore;

            const proof = yield* createDpopProof({
              privateKey: dpopKey.privateKey,
              publicJwk: dpopKey.publicJwk,
              method: "POST",
              url: targetUrl,
              accessToken,
              jti: "jti-1",
            });

            const verified = yield* verifyAndConsumeDpopProof({
              proof,
              method: "POST",
              url: targetUrl,
              expectedThumbprint: dpopKey.thumbprint,
              expectedAccessToken: accessToken,
              replayStore,
            });
            expect(verified.thumbprint).toBe(dpopKey.thumbprint);
            expect(verified.jti).toBe("jti-1");
            expect(verified.ath).toBe(yield* computeDpopAccessTokenHash(accessToken));

            // Replaying the same jti must fail with "replayed".
            const replayErr = yield* Effect.flip(
              verifyAndConsumeDpopProof({
                proof,
                method: "POST",
                url: targetUrl,
                replayStore,
              }),
            );
            expect(replayErr.code).toBe("replayed");

            // Method mismatch
            const methodProof = yield* createDpopProof({
              privateKey: dpopKey.privateKey,
              publicJwk: dpopKey.publicJwk,
              method: "GET",
              url: targetUrl,
            });
            const methodErr = yield* Effect.flip(
              verifyDpopProof({
                proof: methodProof,
                method: "POST",
                url: targetUrl,
              }),
            );
            expect(methodErr.code).toBe("method_mismatch");

            // URL mismatch
            const urlProof = yield* createDpopProof({
              privateKey: dpopKey.privateKey,
              publicJwk: dpopKey.publicJwk,
              method: "POST",
              url: "https://iris.ainslies.us/connect/environments/other/connect",
            });
            const urlErr = yield* Effect.flip(
              verifyDpopProof({
                proof: urlProof,
                method: "POST",
                url: targetUrl,
              }),
            );
            expect(urlErr.code).toBe("url_mismatch");

            // Access token hash mismatch
            const athErr = yield* Effect.flip(
              verifyDpopProof({
                proof,
                method: "POST",
                url: targetUrl,
                expectedAccessToken: "different-access-token",
              }),
            );
            expect(athErr.code).toBe("access_token_hash_mismatch");

            // Expected thumbprint mismatch
            const keyErr = yield* Effect.flip(
              verifyDpopProof({
                proof,
                method: "POST",
                url: targetUrl,
                expectedThumbprint: "other-thumbprint",
              }),
            );
            expect(keyErr.code).toBe("key_mismatch");

            // Outside allowed clock skew window
            const staleProof = yield* createDpopProof({
              privateKey: dpopKey.privateKey,
              publicJwk: dpopKey.publicJwk,
              method: "POST",
              url: targetUrl,
              iat: NOW_SEC - 600,
            });
            const skewErr = yield* Effect.flip(
              verifyDpopProof({
                proof: staleProof,
                method: "POST",
                url: targetUrl,
              }),
            );
            expect(skewErr.code).toBe("time_window");

            // Tampered signature
            const segments = proof.split(".");
            const tamperedSig = `${segments[0]}.${segments[1]}.${segments[2]!.slice(0, -4)}AAAA`;
            const sigErr = yield* Effect.flip(
              verifyDpopProof({
                proof: tamperedSig,
                method: "POST",
                url: targetUrl,
              }),
            );
            expect(sigErr.code).toBe("invalid_signature");
          }),
        ),
    );
  });

  describe("Ed25519 relay <-> environment mutual auth", () => {
    it.effect(
      "signs and verifies mint-bootstrap requests/responses, link proofs, and activity proofs with replay protection",
      () =>
        withStores(
          Effect.gen(function* () {
            const irisKeys = yield* generateEd25519KeyPair("iris-1");
            const envKeys = yield* generateEd25519KeyPair("env-zeus-1");
            const oldEnvKeys = yield* generateEd25519KeyPair("env-zeus-old");
            const replayStore = yield* makeSqliteReplayStore;

            const mintReq = yield* signMintBootstrapRequest({
              privateKey: irisKeys.privateKey,
              irisIssuer: `${IRIS_ISSUER}/`,
              userId: "user-james",
              environmentId: "env-zeus",
              clientProofKeyThumbprint: "jkt-client-1",
              deviceId: "iphone-1",
            });

            const verifiedReq = yield* verifyMintBootstrapRequest({
              publicKey: irisKeys.publicKey,
              token: mintReq.token,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              expectedThumbprint: "jkt-client-1",
            });
            expect(verifiedReq.sub).toBe("user-james");
            expect(verifiedReq.cnf.jkt).toBe("jkt-client-1");
            expect(verifiedReq.deviceId).toBe("iphone-1");

            // Reject wrong thumbprint binding
            const badBind = yield* Effect.flip(
              verifyMintBootstrapRequest({
                publicKey: irisKeys.publicKey,
                token: mintReq.token,
                irisIssuer: IRIS_ISSUER,
                environmentId: "env-zeus",
                expectedThumbprint: "jkt-other",
              }),
            );
            expect(badBind.reason).toBe("claim_mismatch");

            // Environment signs response, Iris verifies across rotated key list
            const mintRespToken = yield* signMintBootstrapResponse({
              privateKey: envKeys.privateKey,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              requestNonce: verifiedReq.nonce,
              clientProofKeyThumbprint: "jkt-client-1",
              credential: "cred-secret-xyz",
            });
            const verifiedResp = yield* verifyMintBootstrapResponse({
              environmentPublicKeys: [oldEnvKeys.publicKey, envKeys.publicKey],
              token: mintRespToken,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              requestNonce: verifiedReq.nonce,
              clientProofKeyThumbprint: "jkt-client-1",
            });
            expect(verifiedResp.credential).toBe("cred-secret-xyz");

            // Environment link proof + replay guard
            const envSpki = yield* Jwk.exportSpki(
              yield* Jwk.importPublic(envKeys.publicKey, "EdDSA"),
              { format: "pem" },
            );
            const linkProof = yield* signEnvironmentLinkProof({
              privateKey: envKeys.privateKey,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              label: "zeus",
              endpointHttp: "https://prod-0123456789abcdef.tunnels.ainslies.us/",
              endpointWs: "wss://prod-0123456789abcdef.tunnels.ainslies.us/ws",
              providerKind: "cloudflare_tunnel",
            });
            const verifiedLink = yield* verifyEnvironmentLinkProof({
              publicKey: envSpki,
              token: linkProof,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              expectedEndpointHttp: "https://prod-0123456789abcdef.tunnels.ainslies.us/",
              expectedEndpointWs: "wss://prod-0123456789abcdef.tunnels.ainslies.us/ws",
              replayStore,
            });
            expect(verifiedLink.label).toBe("zeus");

            const replayedLink = yield* Effect.flip(
              verifyEnvironmentLinkProof({
                publicKey: envSpki,
                token: linkProof,
                irisIssuer: IRIS_ISSUER,
                environmentId: "env-zeus",
                replayStore,
              }),
            );
            expect(replayedLink.reason).toBe("replayed");

            // Activity publish proof + stateHash validation + replay guard
            const activityProof = yield* signEnvironmentActivityProof({
              privateKey: envKeys.privateKey,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              threadId: "thread-42",
              stateHash: "sha256-abc",
            });
            const verifiedActivity = yield* verifyEnvironmentActivityProof({
              publicKey: envKeys.publicKey,
              token: activityProof,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              threadId: "thread-42",
              expectedStateHash: "sha256-abc",
              replayStore,
            });
            expect(verifiedActivity.threadId).toBe("thread-42");

            const replayedActivity = yield* Effect.flip(
              verifyEnvironmentActivityProof({
                publicKey: envKeys.publicKey,
                token: activityProof,
                irisIssuer: IRIS_ISSUER,
                environmentId: "env-zeus",
                threadId: "thread-42",
                expectedStateHash: "sha256-abc",
                replayStore,
              }),
            );
            expect(replayedActivity.reason).toBe("replayed");
          }),
        ),
    );
  });

  describe("Managed Cloudflare Tunnels planner & anti-SSRF validation", () => {
    it.effect(
      "plans deterministic hostnames, reuse vs reconfigure, generation-locked reclamation, and blocks SSRF origins",
      () =>
        Effect.gen(function* () {
          const endpointKey = yield* deriveManagedEndpointKey({
            stage: "prod",
            userId: "user-james",
            environmentId: "env-zeus",
          });
          expect(endpointKey).toMatch(/^[0-9a-f]{16}$/);

          const hostnameRes = managedTunnelHostname("prod", "tunnels.ainslies.us", endpointKey);
          expect(Result.isSuccess(hostnameRes)).toBe(true);
          const hostname = Result.getOrThrow(hostnameRes);
          expect(hostname).toBe(`prod-${endpointKey}.tunnels.ainslies.us`);
          expect(isManagedTunnelHostname(hostname, "tunnels.ainslies.us")).toBe(true);
          expect(isManagedTunnelHostname("evil.example.com", "tunnels.ainslies.us")).toBe(false);

          // Origin validation: loopback allowed, non-loopback rejected
          expect(
            Result.getOrThrow(
              validateManagedTunnelOrigin({ localHttpHost: "127.0.0.1", localHttpPort: 3773 }),
            ),
          ).toBe("http://127.0.0.1:3773");
          expect(
            Result.getOrThrow(
              validateManagedTunnelOrigin({ localHttpHost: "::1", localHttpPort: 3773 }),
            ),
          ).toBe("http://[::1]:3773");
          expect(
            Result.isFailure(
              validateManagedTunnelOrigin({ localHttpHost: "169.254.169.254", localHttpPort: 80 }),
            ),
          ).toBe(true);
          expect(
            Result.isFailure(
              validateManagedTunnelOrigin({ localHttpHost: "10.0.0.5", localHttpPort: 3773 }),
            ),
          ).toBe(true);
          expect(
            Result.isFailure(
              validateManagedTunnelOrigin({ localHttpHost: "127.0.0.1", localHttpPort: 0 }),
            ),
          ).toBe(true);

          // External endpoint URL anti-SSRF validation
          expect(Result.isSuccess(validateEndpointUrl("https://zeus.tunnels.ainslies.us/"))).toBe(
            true,
          );
          expect(Result.isFailure(validateEndpointUrl("http://zeus.tunnels.ainslies.us/"))).toBe(
            true,
          );
          expect(
            Result.isFailure(validateEndpointUrl("https://169.254.169.254/latest/meta-data")),
          ).toBe(true);
          expect(Result.isFailure(validateEndpointUrl("https://10.0.0.1/api"))).toBe(true);
          expect(Result.isFailure(validateEndpointUrl("https://metadata.google.internal/"))).toBe(
            true,
          );
          expect(
            Result.isFailure(validateEndpointUrl("https://user:pass@zeus.tunnels.ainslies.us/")),
          ).toBe(true);
          expect(Result.isFailure(validateEndpointUrl("file:///etc/passwd"))).toBe(true);
          expect(
            Result.isSuccess(
              validateEndpointUrl("http://127.0.0.1:3773/", { allowLoopbackCleartext: true }),
            ),
          ).toBe(true);

          // Pure allocation planner: create -> reuse -> reconfigure
          const createPlan = yield* planManagedTunnelAllocation({
            stage: "prod",
            baseDomain: "tunnels.ainslies.us",
            userId: "user-james",
            environmentId: "env-zeus",
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            existing: null,
          });
          expect(createPlan.action).toBe("create");
          expect(createPlan.nextGeneration).toBe(1);

          const existingAllocation = {
            userId: "user-james",
            environmentId: "env-zeus",
            hostname: createPlan.hostname,
            tunnelId: "tun-1",
            tunnelName: createPlan.tunnelName,
            dnsRecordId: "dns-1",
            readyAt: NOW_MS - 60_000,
            tunnelReleasedAt: null,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            generation: 1,
            updatedAt: NOW_MS - 60_000,
          };

          const reusePlan = yield* planManagedTunnelAllocation({
            stage: "prod",
            baseDomain: "tunnels.ainslies.us",
            userId: "user-james",
            environmentId: "env-zeus",
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            existing: existingAllocation,
          });
          expect(reusePlan.action).toBe("reuse");
          expect(reusePlan.nextGeneration).toBe(1);

          const reconfigPlan = yield* planManagedTunnelAllocation({
            stage: "prod",
            baseDomain: "tunnels.ainslies.us",
            userId: "user-james",
            environmentId: "env-zeus",
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
            existing: existingAllocation,
          });
          expect(reconfigPlan.action).toBe("reconfigure");
          expect(reconfigPlan.nextGeneration).toBe(2);

          // Generation-locked reclamation
          expect(
            planGenerationLockedReclamation({
              current: existingAllocation,
              expectedGeneration: 1,
              expectedTunnelId: "tun-1",
              nowMs: NOW_MS,
              idleThresholdMs: 30_000,
            }),
          ).toEqual({
            decision: "reclaim",
            tunnelId: "tun-1",
            dnsRecordId: "dns-1",
            expectedGeneration: 1,
            nextGeneration: 2,
          });

          expect(
            planGenerationLockedReclamation({
              current: { ...existingAllocation, generation: 2 },
              expectedGeneration: 1,
              expectedTunnelId: "tun-1",
              nowMs: NOW_MS,
              idleThresholdMs: 30_000,
            }),
          ).toEqual({ decision: "skip", reason: "generation_mismatch" });

          expect(
            planGenerationLockedReclamation({
              current: existingAllocation,
              expectedGeneration: 1,
              nowMs: NOW_MS,
              idleThresholdMs: 120_000,
            }),
          ).toEqual({ decision: "skip", reason: "not_idle" });
        }).pipe(Effect.provide(cryptoLayer)),
    );
  });

  describe("APNs & FCM push job schemas and queue batch consumers", () => {
    it.effect("signs, decodes, validates, and consumes APNs and FCM queue batches", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const secret = Redacted.make("iris-push-hmac-secret-key-32bytes");
        const createdAt = DateTime.formatIso(DateTime.makeUnsafe(NOW_MS));
        const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + 300_000));

        const apnsPayload = {
          version: 1 as const,
          jobId: "apns-job-1",
          kind: "push_notification" as const,
          target: {
            userId: "user-james",
            deviceId: "iphone-1",
            token: "apns-device-token",
            apsEnvironment: "production" as const,
          },
          aggregate: null,
          notification: {
            title: "Agent needs approval",
            body: "Approve git push?",
            environmentId: "env-zeus",
            threadId: "thread-1",
            deepLink: "/env-zeus/thread-1",
            phase: "waiting_approval" as const,
          },
          createdAt,
          expiresAt,
        };

        const signedApns = yield* signApnsDeliveryJob({ secret, payload: apnsPayload });
        const decodedApns = yield* decodeAndValidateApnsJob(signedApns, { secret });
        expect(decodedApns.jobId).toBe("apns-job-1");

        const tamperedApns = { ...signedApns, signature: "bad-signature" };
        const badSigErr = yield* Effect.flip(decodeAndValidateApnsJob(tamperedApns, { secret }));
        expect(badSigErr.reason).toBe("invalid_signature");

        const badShapeErr = yield* Effect.flip(
          decodeAndValidateApnsJob({
            ...apnsPayload,
            kind: "live_activity_update",
            aggregate: null,
          }),
        );
        expect(badShapeErr.reason).toBe("shape_invalid");

        const fcmPayload = {
          version: 1 as const,
          jobId: "fcm-job-1",
          kind: "activity_sync" as const,
          target: {
            userId: "user-james",
            deviceId: "pixel-1",
            token: "fcm-token-1",
          },
          data: fitFcmData({
            active: "true",
            activity_body: "x".repeat(5_000),
          }),
          createdAt,
          expiresAt,
        };
        expect(fcmPayload.data["activity_body"]!.length).toBeLessThan(3_800);

        const signedFcm = yield* signFcmDeliveryJob({ secret, payload: fcmPayload });
        const decodedFcm = yield* decodeAndValidateFcmJob(signedFcm, { secret });
        expect(decodedFcm.jobId).toBe("fcm-job-1");

        // Batch consumer acks success, retries transient failure, acks permanent failure, drops invalid
        const makeMsg = (id: string, body: unknown) => {
          const state = { acked: 0, retried: 0 };
          const msg: QueueMessage<unknown> = {
            id,
            body,
            ack: () => {
              state.acked += 1;
            },
            retry: () => {
              state.retried += 1;
            },
          };
          return { msg, state };
        };

        const apnsOk = makeMsg("m1", signedApns);
        const apnsRetry = makeMsg(
          "m2",
          yield* signApnsDeliveryJob({ secret, payload: { ...apnsPayload, jobId: "apns-retry" } }),
        );
        const apnsDrop = makeMsg("m3", { bogus: true });

        const apnsResult = yield* consumeApnsBatch(
          [apnsOk.msg, apnsRetry.msg, apnsDrop.msg],
          (job) =>
            job.jobId === "apns-retry"
              ? Effect.fail(
                  new PushDeliveryError({
                    provider: "apns",
                    retryable: true,
                    reason: "service_unavailable",
                    statusCode: 503,
                  }),
                )
              : Effect.void,
          { secret },
        );
        expect(apnsResult).toEqual({ acked: 1, retried: 1, dropped: 1 });
        expect(apnsOk.state).toEqual({ acked: 1, retried: 0 });
        expect(apnsRetry.state).toEqual({ acked: 0, retried: 1 });
        expect(apnsDrop.state).toEqual({ acked: 1, retried: 0 });

        const fcmPermFail = makeMsg("f1", signedFcm);
        const fcmResult = yield* consumeFcmBatch(
          [fcmPermFail.msg],
          () =>
            Effect.fail(
              new PushDeliveryError({
                provider: "fcm",
                retryable: false,
                reason: "unregistered_token",
                statusCode: 404,
              }),
            ),
          { secret },
        );
        expect(fcmResult).toEqual({ acked: 1, retried: 0, dropped: 0 });
        expect(fcmPermFail.state).toEqual({ acked: 1, retried: 0 });
      }).pipe(Effect.provide(cryptoLayer)),
    );
  });

  describe("/connect/* HTTP router", () => {
    it.effect(
      "routes environments, DPoP-authenticated connect, mobile devices, and webhook inbox end-to-end",
      () =>
        withStores(
          Effect.gen(function* () {
            const kcPair = yield* Jwk.generateKeyPair({ algorithm: "ES256", kid: "kc-1" });
            const kcSigningKey = yield* Jwk.importPrivate(kcPair.privateKey, "ES256");
            const authLayer = makeKeycloakAuthLayer({
              issuer: KC_ISSUER,
              audience: "iris",
            }).pipe(Layer.provide(Jwks.layerLocal({ keys: [kcPair.publicKey] })));

            const bearer = Redacted.value(
              yield* Jwt.sign(
                KeycloakClaims,
                {
                  iss: KC_ISSUER,
                  sub: "user-james",
                  aud: "iris",
                  exp: NOW_SEC + 300,
                  preferred_username: "james",
                  realm_access: { roles: ["iris-operator"] },
                },
                kcSigningKey,
                { kid: "kc-1" },
              ),
            );

            const irisMintKeys = yield* generateEd25519KeyPair("iris-mint");
            const envKeys = yield* generateEd25519KeyPair("env-zeus");
            const envSpki = yield* Jwk.exportSpki(
              yield* Jwk.importPublic(envKeys.publicKey, "EdDSA"),
              { format: "pem" },
            );
            const endpointKey = yield* deriveManagedEndpointKey({
              stage: "prod",
              userId: "user-james",
              environmentId: "env-zeus",
            });
            const envHttp = `https://prod-${endpointKey}.tunnels.ainslies.us/`;
            const envWs = `wss://prod-${endpointKey}.tunnels.ainslies.us/ws`;

            const sql = yield* SqlClient.SqlClient;
            const runSql = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
              eff.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

            const router = makeConnectRouter({
              irisIssuer: IRIS_ISSUER,
              mintPrivateKey: irisMintKeys.privateKey,
              requireAccessTokenHash: true,
              connect: {
                upsertEnvironmentLink: (input) => runSql(ConnectStore.upsertEnvironmentLink(input)),
                revokeEnvironmentLink: (userId, environmentId, revokedAt) =>
                  runSql(ConnectStore.revokeEnvironmentLink(userId, environmentId, revokedAt)),
                listEnvironments: (userId) => runSql(ConnectStore.listEnvironments(userId)),
                recordDpopProof: (params) => runSql(ConnectStore.recordDpopProof(params)),
                upsertMobileDevice: (device) => runSql(ConnectStore.upsertMobileDevice(device)),
                listMobileDevices: (userId) =>
                  runSql(ConnectStore.listMobileDevices(userId)).pipe(
                    Effect.map((rows) =>
                      rows.map((row) => ({
                        deviceId: row.device_id,
                        label: row.label,
                        platform: row.platform,
                        pushToken: row.push_token,
                        apsEnvironment: row.aps_environment,
                        updatedAt: row.updated_at,
                      })),
                    ),
                  ),
              },
              hookInbox: {
                hold: (_key, hook, baseUrl) =>
                  runSql(HookInboxStore.hold(hook, baseUrl)).pipe(
                    Effect.map((dueAt) => dueAt !== null),
                  ),
                wake: (_key, baseUrl) => runSql(HookInboxStore.wake(baseUrl)),
                clear: () => runSql(HookInboxStore.clear),
                pendingCount: () => runSql(HookInboxStore.pendingCount),
              },
              resolveHookTarget: (key) => Effect.succeed(key === endpointKey ? envHttp : null),
            });

            const callJson = (req: Request) =>
              router.handle(req).pipe(
                Effect.provide(authLayer),
                Effect.flatMap((res) =>
                  Effect.promise(async () => {
                    const web = HttpServerResponse.toWeb(res);
                    const body = (await web.json()) as Record<string, unknown>;
                    return { status: web.status, headers: web.headers, body };
                  }),
                ),
              );

            // 1. Reject unauthenticated GET /connect/environments
            const unauthRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/environments`, { method: "GET" }),
            );
            expect(unauthRes.status).toBe(401);

            // 2. Reject SSRF environment endpoint
            const ssrfRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/environments`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${bearer}`,
                  "content-type": "application/json",
                },
                body: jsonBody({
                  environmentId: "env-bad",
                  label: "bad",
                  publicKey: envSpki,
                  endpointHttp: "http://169.254.169.254/latest",
                  endpointWs: "wss://evil.example.com/ws",
                  providerKind: "manual",
                }),
              }),
            );
            expect(ssrfRes.status).toBe(400);
            expect(ssrfRes.body["error"]).toBe("invalid_endpoint");

            // 3. Link environment with valid Ed25519 linkProof
            const linkProof = yield* signEnvironmentLinkProof({
              privateKey: envKeys.privateKey,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              label: "zeus",
              endpointHttp: envHttp,
              endpointWs: envWs,
              providerKind: "cloudflare_tunnel",
            });
            const createRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/environments`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${bearer}`,
                  "content-type": "application/json",
                },
                body: jsonBody({
                  environmentId: "env-zeus",
                  label: "zeus",
                  publicKey: envSpki,
                  endpointHttp: envHttp,
                  endpointWs: envWs,
                  providerKind: "cloudflare_tunnel",
                  holdWebhooksEnabled: true,
                  linkProof,
                }),
              }),
            );
            expect(createRes.status).toBe(201);

            const listRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/environments`, {
                method: "GET",
                headers: { authorization: `Bearer ${bearer}` },
              }),
            );
            expect(listRes.status).toBe(200);
            expect(listRes.body["environments"]).toHaveLength(1);

            // 4. POST /connect/environments/env-zeus/connect with DPoP + ath binding
            const dpopKey = yield* generateDpopKey;
            const connectUrl = `${IRIS_ISSUER}/connect/environments/env-zeus/connect`;
            const dpopProof = yield* createDpopProof({
              privateKey: dpopKey.privateKey,
              publicJwk: dpopKey.publicJwk,
              method: "POST",
              url: connectUrl,
              accessToken: bearer,
            });
            const connectRes = yield* callJson(
              new Request(connectUrl, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${bearer}`,
                  dpop: dpopProof,
                  "content-type": "application/json",
                },
                body: jsonBody({
                  deviceId: "iphone-1",
                }),
              }),
            );
            expect(connectRes.status).toBe(200);
            expect(connectRes.headers.get("cache-control")).toBe("no-store");
            expect(connectRes.body["clientProofKeyThumbprint"]).toBe(dpopKey.thumbprint);
            expect(typeof connectRes.body["bootstrapToken"]).toBe("string");

            // Verify minted Ed25519 bootstrap token is bound to client DPoP thumbprint
            const verifiedBootstrap = yield* verifyMintBootstrapRequest({
              publicKey: irisMintKeys.publicKey,
              token: connectRes.body["bootstrapToken"] as string,
              irisIssuer: IRIS_ISSUER,
              environmentId: "env-zeus",
              expectedThumbprint: dpopKey.thumbprint,
            });
            expect(verifiedBootstrap.sub).toBe("user-james");
            expect(verifiedBootstrap.deviceId).toBe("iphone-1");

            // Replay of same DPoP proof fails with 401 + WWW-Authenticate: DPoP
            const replayRes = yield* callJson(
              new Request(connectUrl, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${bearer}`,
                  dpop: dpopProof,
                },
              }),
            );
            expect(replayRes.status).toBe(401);
            expect(replayRes.headers.get("www-authenticate")).toBe("DPoP");
            expect(replayRes.body["code"]).toBe("replayed");

            // 5. Register and list mobile devices
            const devPost = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/devices`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${bearer}`,
                  "content-type": "application/json",
                },
                body: jsonBody({
                  deviceId: "iphone-1",
                  label: "James iPhone",
                  platform: "ios",
                  pushToken: "apns-tok-1",
                  apsEnvironment: "production",
                  preferences: { notificationsEnabled: true },
                }),
              }),
            );
            expect(devPost.status).toBe(200);

            const devList = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/devices`, {
                method: "GET",
                headers: { authorization: `Bearer ${bearer}` },
              }),
            );
            expect(devList.status).toBe(200);
            expect(devList.body["devices"]).toHaveLength(1);

            // 6. Inbound webhook held in HookInboxStore, checked via /status, woken, and cleared
            const hookRes = yield* callJson(
              new Request(
                `${IRIS_ISSUER}/connect/hooks/${endpointKey}/github-1/sec-tok?event=push`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-github-event": "push",
                    traceparent: "00-1234-5678-01",
                  },
                  body: '{"ref":"refs/heads/main"}',
                },
              ),
            );
            expect(hookRes.status).toBe(202);
            expect(hookRes.body["held"]).toBe(true);

            const statusRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/hooks/${endpointKey}/status`, {
                method: "GET",
                headers: { authorization: `Bearer ${bearer}` },
              }),
            );
            expect(statusRes.status).toBe(200);
            expect(statusRes.body["pendingCount"]).toBe(1);

            const wakeRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/hooks/${endpointKey}/wake`, {
                method: "POST",
                headers: {
                  authorization: `Bearer ${bearer}`,
                  "content-type": "application/json",
                },
                body: jsonBody({
                  baseUrl: envHttp,
                }),
              }),
            );
            expect(wakeRes.status).toBe(200);
            expect(wakeRes.body["woke"]).toBe(true);

            const clearRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/hooks/${endpointKey}`, {
                method: "DELETE",
                headers: { authorization: `Bearer ${bearer}` },
              }),
            );
            expect(clearRes.status).toBe(200);
            expect(yield* HookInboxStore.pendingCount).toBe(0);

            // 7. Revoke environment link
            const delEnvRes = yield* callJson(
              new Request(`${IRIS_ISSUER}/connect/environments/env-zeus`, {
                method: "DELETE",
                headers: { authorization: `Bearer ${bearer}` },
              }),
            );
            expect(delEnvRes.status).toBe(200);
            expect(delEnvRes.body["revoked"]).toBe(true);
          }),
        ),
    );
  });
});
