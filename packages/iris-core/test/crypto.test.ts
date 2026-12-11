import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import {
  AES_256_KEY_BYTES,
  AES_GCM_IV_BYTES,
  CredentialCryptoError,
  CredentialCryptoLayer,
  decryptCredential,
  encryptCredential,
  fingerprintCredential,
  parseCredentialKey,
  rotateCredentialEnvelope,
} from "../src/crypto/index.ts";

const makeKeyBytes = (seed: number): Redacted.Redacted<Uint8Array> => {
  const bytes = new Uint8Array(AES_256_KEY_BYTES);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = (seed + i * 17) & 0xff;
  }
  return Redacted.make(bytes);
};

describe("crypto envelope & fingerprinting", () => {
  it.effect("round-trips AES-256-GCM envelope encryption with fresh 12-byte IVs", () =>
    Effect.gen(function* () {
      const keyV1 = makeKeyBytes(1);
      const plaintext = Redacted.make(
        '{"accessToken":"sk-ant-oat01-secret","refreshToken":"rt-1"}',
      );

      const env1 = yield* encryptCredential({
        accountId: "claude-primary",
        plaintext,
        keyVersion: 1,
        key: keyV1,
      });
      const env2 = yield* encryptCredential({
        accountId: "claude-primary",
        plaintext,
        keyVersion: 1,
        key: keyV1,
      });

      expect(env1.keyVersion).toBe(1);
      expect(env1.iv).not.toBe(env2.iv);
      expect(env1.ciphertext).not.toBe(env2.ciphertext);

      const ivBytes = Base64.decode(env1.iv);
      expect(Result.isSuccess(ivBytes)).toBe(true);
      if (Result.isSuccess(ivBytes)) {
        expect(ivBytes.success.byteLength).toBe(AES_GCM_IV_BYTES);
      }

      const decrypted = yield* decryptCredential({
        accountId: "claude-primary",
        envelope: env1,
        keys: keyV1,
      });
      expect(Redacted.value(decrypted)).toBe(Redacted.value(plaintext));
    }).pipe(Effect.provide(CredentialCryptoLayer)),
  );

  it.effect("rejects AAD mismatch when accountId or keyVersion differs", () =>
    Effect.gen(function* () {
      const keyV1 = makeKeyBytes(2);
      const env = yield* encryptCredential({
        accountId: "acct-alpha",
        plaintext: "secret-token",
        keyVersion: 1,
        key: keyV1,
      });

      const wrongAccountErr = yield* Effect.flip(
        decryptCredential({
          accountId: "acct-beta",
          envelope: env,
          keys: keyV1,
        }),
      );
      expect(wrongAccountErr).toBeInstanceOf(CredentialCryptoError);
      expect(wrongAccountErr.reason).toBe("decryption_failed");

      const tamperedVersionErr = yield* Effect.flip(
        decryptCredential({
          accountId: "acct-alpha",
          envelope: { ...env, keyVersion: 2 },
          keys: { 1: keyV1, 2: keyV1 },
        }),
      );
      expect(tamperedVersionErr).toBeInstanceOf(CredentialCryptoError);
      expect(tamperedVersionErr.reason).toBe("decryption_failed");
    }).pipe(Effect.provide(CredentialCryptoLayer)),
  );

  it.effect("rejects tampered ciphertext, tag, and IV", () =>
    Effect.gen(function* () {
      const keyV1 = makeKeyBytes(3);
      const env = yield* encryptCredential({
        accountId: "acct-tamper",
        plaintext: "sensitive-refresh-grant",
        keyVersion: 1,
        key: keyV1,
      });

      const ctDecoded = Base64.decode(env.ciphertext);
      expect(Result.isSuccess(ctDecoded)).toBe(true);
      if (Result.isSuccess(ctDecoded)) {
        const flippedBody = new Uint8Array(ctDecoded.success);
        flippedBody[0] = (flippedBody[0] ?? 0) ^ 0x01;
        const bodyErr = yield* Effect.flip(
          decryptCredential({
            accountId: "acct-tamper",
            envelope: { ...env, ciphertext: Base64.encode(flippedBody) },
            keys: keyV1,
          }),
        );
        expect(bodyErr.reason).toBe("decryption_failed");

        const flippedTag = new Uint8Array(ctDecoded.success);
        flippedTag[flippedTag.length - 1] = (flippedTag[flippedTag.length - 1] ?? 0) ^ 0x80;
        const tagErr = yield* Effect.flip(
          decryptCredential({
            accountId: "acct-tamper",
            envelope: { ...env, ciphertext: Base64.encode(flippedTag) },
            keys: keyV1,
          }),
        );
        expect(tagErr.reason).toBe("decryption_failed");
      }

      const ivDecoded = Base64.decode(env.iv);
      expect(Result.isSuccess(ivDecoded)).toBe(true);
      if (Result.isSuccess(ivDecoded)) {
        const flippedIv = new Uint8Array(ivDecoded.success);
        flippedIv[0] = (flippedIv[0] ?? 0) ^ 0xff;
        const ivErr = yield* Effect.flip(
          decryptCredential({
            accountId: "acct-tamper",
            envelope: { ...env, iv: Base64.encode(flippedIv) },
            keys: keyV1,
          }),
        );
        expect(ivErr.reason).toBe("decryption_failed");
      }
    }).pipe(Effect.provide(CredentialCryptoLayer)),
  );

  it.effect("supports key-version rotation and rejects retired key versions", () =>
    Effect.gen(function* () {
      const keyV1 = makeKeyBytes(10);
      const keyV2 = makeKeyBytes(20);
      const secret = "oauth-refresh-token-value";

      const envV1 = yield* encryptCredential({
        accountId: "codex-1",
        plaintext: secret,
        keyVersion: 1,
        key: keyV1,
      });

      const rotatedV2 = yield* rotateCredentialEnvelope({
        accountId: "codex-1",
        envelope: envV1,
        keyRing: {
          activeVersion: 2,
          keys: { 1: keyV1, 2: keyV2 },
        },
      });
      expect(rotatedV2.keyVersion).toBe(2);

      const retiredKeys = new Map([[2, keyV2]]);
      const decryptedV2 = yield* decryptCredential({
        accountId: "codex-1",
        envelope: rotatedV2,
        keys: retiredKeys,
      });
      expect(Redacted.value(decryptedV2)).toBe(secret);

      const unknownErr = yield* Effect.flip(
        decryptCredential({
          accountId: "codex-1",
          envelope: envV1,
          keys: retiredKeys,
        }),
      );
      expect(unknownErr.reason).toBe("unknown_key_version");
    }).pipe(Effect.provide(CredentialCryptoLayer)),
  );

  it.effect("parses hex, base64, and raw 32-byte keys and rejects invalid lengths", () =>
    Effect.gen(function* () {
      const raw = Redacted.value(makeKeyBytes(42));
      const fromHex = yield* parseCredentialKey(Redacted.make(Hex.encode(raw)));
      const fromB64 = yield* parseCredentialKey(Redacted.make(Base64.encode(raw)));
      const fromRaw = yield* parseCredentialKey(Redacted.make(raw));

      expect(Redacted.value(fromHex)).toEqual(raw);
      expect(Redacted.value(fromB64)).toEqual(raw);
      expect(Redacted.value(fromRaw)).toEqual(raw);

      const shortErr = yield* Effect.flip(parseCredentialKey(Redacted.make(new Uint8Array(16))));
      expect(shortErr.reason).toBe("invalid_key");
    }),
  );

  it.effect("computes deterministic SHA-256 credential fingerprints", () =>
    Effect.gen(function* () {
      const abc = yield* fingerprintCredential("abc");
      expect(abc).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

      const fp1 = yield* fingerprintCredential(Redacted.make("sk-ant-oat01-token-a"));
      const fp2 = yield* fingerprintCredential("sk-ant-oat01-token-a");
      const fp3 = yield* fingerprintCredential("sk-ant-oat01-token-b");

      expect(fp1).toBe(fp2);
      expect(fp1).not.toBe(fp3);
      expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    }).pipe(Effect.provide(CredentialCryptoLayer)),
  );
});
