import { describe, expect, it } from "@effect/vitest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  IRIS_EGRESS_METHOD_HEADER,
  IRIS_EGRESS_REPLAY_WINDOW_MS,
  IRIS_EGRESS_SIG_HEADER,
  IRIS_EGRESS_TARGET_HEADER,
  IRIS_EGRESS_TS_HEADER,
  signEgressRequest,
  verifyEgressRequest,
} from "./hmac.ts";

const macLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));
const TEST_SECRET = Redacted.make("iris-test-egress-shared-secret-32b");
const BASE_TIME_MS = 1_765_465_200_000;

describe("@lathe/iris-core egress HMAC auth", () => {
  it.effect("signs and verifies a request targeting an allowlisted upstream host", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_TIME_MS);
      const signed = yield* signEgressRequest({
        method: "post",
        target: "https://chatgpt.com/backend-api/codex/responses",
        secret: TEST_SECRET,
      });

      expect(signed[IRIS_EGRESS_METHOD_HEADER]).toBe("POST");
      expect(signed[IRIS_EGRESS_TS_HEADER]).toBe(String(BASE_TIME_MS));
      expect(signed[IRIS_EGRESS_SIG_HEADER]).toMatch(/^[0-9a-f]{64}$/);

      const verified = yield* verifyEgressRequest({
        headers: signed,
        secret: TEST_SECRET,
      });

      expect(verified.method).toBe("POST");
      expect(verified.target).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(verified.timestampMs).toBe(BASE_TIME_MS);
    }).pipe(Effect.provide(macLayer)),
  );

  it.effect("rejects timestamps outside the 30s replay window", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_TIME_MS);
      const signed = yield* signEgressRequest({
        method: "POST",
        target: "https://api.anthropic.com/v1/messages",
        secret: TEST_SECRET,
      });

      yield* TestClock.setTime(BASE_TIME_MS + IRIS_EGRESS_REPLAY_WINDOW_MS + 1);
      const expired = yield* Effect.flip(
        verifyEgressRequest({ headers: signed, secret: TEST_SECRET }),
      );
      expect(expired.reason).toBe("timestamp_out_of_window");

      yield* TestClock.setTime(BASE_TIME_MS - IRIS_EGRESS_REPLAY_WINDOW_MS - 1);
      const future = yield* Effect.flip(
        verifyEgressRequest({ headers: signed, secret: TEST_SECRET }),
      );
      expect(future.reason).toBe("timestamp_out_of_window");
    }).pipe(Effect.provide(macLayer)),
  );

  it.effect("rejects tampered targets, wrong secrets, and disallowed upstream hosts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_TIME_MS);
      const signed = yield* signEgressRequest({
        method: "POST",
        target: "https://api.anthropic.com/v1/messages",
        secret: TEST_SECRET,
      });

      const wrongTarget = yield* Effect.flip(
        verifyEgressRequest({
          headers: {
            ...signed,
            [IRIS_EGRESS_TARGET_HEADER]: "https://api.openai.com/v1/responses",
          },
          secret: TEST_SECRET,
        }),
      );
      expect(wrongTarget.reason).toBe("invalid_signature");

      const wrongSecret = yield* Effect.flip(
        verifyEgressRequest({
          headers: signed,
          secret: Redacted.make("different-secret"),
        }),
      );
      expect(wrongSecret.reason).toBe("invalid_signature");

      const disallowed = yield* Effect.flip(
        signEgressRequest({
          method: "GET",
          target: "https://evil.example.com/steal",
          secret: TEST_SECRET,
        }),
      );
      expect(disallowed.reason).toBe("host_not_allowed");

      const nonHttps = yield* Effect.flip(
        signEgressRequest({
          method: "GET",
          target: "http://api.anthropic.com/v1/messages",
          secret: TEST_SECRET,
        }),
      );
      expect(nonHttps.reason).toBe("invalid_target");
    }).pipe(Effect.provide(macLayer)),
  );
});
