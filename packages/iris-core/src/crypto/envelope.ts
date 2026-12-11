import * as Aead from "effect/crypto/Aead";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const AES_256_KEY_BYTES = 32;
export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const CredentialCryptoErrorReason = Schema.Literals([
  "invalid_key",
  "invalid_account_id",
  "unknown_key_version",
  "invalid_envelope",
  "encryption_failed",
  "decryption_failed",
]);
export type CredentialCryptoErrorReason = typeof CredentialCryptoErrorReason.Type;

export class CredentialCryptoError extends Schema.TaggedError<CredentialCryptoError>()(
  "CredentialCryptoError",
  {
    reason: CredentialCryptoErrorReason,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const EncryptedCredentialEnvelope = Schema.Struct({
  keyVersion: Schema.Int,
  iv: Schema.String,
  ciphertext: Schema.String,
});
export type EncryptedCredentialEnvelope = typeof EncryptedCredentialEnvelope.Type;

export interface CredentialKeyRing {
  readonly activeVersion: number;
  readonly keys: Readonly<Record<number, Redacted.Redacted<Uint8Array>>>;
}

export type CredentialKeyLookup =
  | Redacted.Redacted<Uint8Array>
  | Readonly<Record<number, Redacted.Redacted<Uint8Array>>>
  | ReadonlyMap<number, Redacted.Redacted<Uint8Array>>;

export const CredentialCryptoLayer = Layer.mergeAll(
  Aead.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
  Digest.layerWebCrypto,
);

export function buildCredentialAad(accountId: string, keyVersion: number): Uint8Array {
  return textEncoder.encode(`iris-credential:v1:${keyVersion}:${accountId}`);
}

export const parseCredentialKey = Effect.fn("iris.crypto.parseCredentialKey")(function* (
  input: Redacted.Redacted<Uint8Array | string>,
) {
  const raw = Redacted.value(input);
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else {
    const trimmed = raw.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      const hexRes = Hex.decode(trimmed);
      if (Result.isFailure(hexRes)) {
        return yield* new CredentialCryptoError({
          reason: "invalid_key",
          detail: "Credential encryption key is not valid hex",
        });
      }
      bytes = hexRes.success;
    } else {
      const b64Res = Base64.decodeLenient(trimmed);
      if (Result.isFailure(b64Res)) {
        return yield* new CredentialCryptoError({
          reason: "invalid_key",
          detail: "Credential encryption key must be 32 raw bytes, 64 hex chars, or base64",
        });
      }
      bytes = b64Res.success;
    }
  }
  if (bytes.byteLength !== AES_256_KEY_BYTES) {
    return yield* new CredentialCryptoError({
      reason: "invalid_key",
      detail: `Credential encryption key must be ${AES_256_KEY_BYTES} bytes, got ${bytes.byteLength}`,
    });
  }
  return Redacted.make(new Uint8Array(bytes));
});

const importAes256GcmKey = (keyBytes: Redacted.Redacted<Uint8Array>) =>
  Aead.key(Aead.aes256Gcm, Redacted.value(keyBytes)).pipe(
    Effect.mapError(
      (err) =>
        new CredentialCryptoError({
          reason: "invalid_key",
          detail: err.message,
        }),
    ),
  );

function resolveKeyForVersion(
  keys: CredentialKeyLookup,
  keyVersion: number,
): Redacted.Redacted<Uint8Array> | undefined {
  if (Redacted.isRedacted(keys)) {
    return keys;
  }
  if (keys instanceof Map) {
    return keys.get(keyVersion);
  }
  return (keys as Readonly<Record<number, Redacted.Redacted<Uint8Array> | undefined>>)[keyVersion];
}

export const encryptCredential = Effect.fn("iris.crypto.encryptCredential")(function* (params: {
  readonly accountId: string;
  readonly plaintext: Redacted.Redacted<string> | string;
  readonly keyVersion: number;
  readonly key: Redacted.Redacted<Uint8Array>;
}) {
  if (params.accountId.length === 0) {
    return yield* new CredentialCryptoError({
      reason: "invalid_account_id",
      detail: "accountId must be non-empty",
    });
  }
  if (!Number.isInteger(params.keyVersion) || params.keyVersion < 1) {
    return yield* new CredentialCryptoError({
      reason: "invalid_key",
      detail: `keyVersion must be a positive integer, got ${params.keyVersion}`,
    });
  }

  const aead = yield* Aead.Aead;
  const random = yield* SecureRandom.SecureRandom;
  const aeadKey = yield* importAes256GcmKey(params.key);
  const iv = yield* random.randomBytes(AES_GCM_IV_BYTES);
  const aad = buildCredentialAad(params.accountId, params.keyVersion);
  const secretText = Redacted.isRedacted(params.plaintext)
    ? Redacted.value(params.plaintext)
    : params.plaintext;
  const plaintextBytes = textEncoder.encode(secretText);

  const sealed = yield* aead.encrypt(aeadKey, plaintextBytes, { nonce: iv, aad }).pipe(
    Effect.mapError(
      (err) =>
        new CredentialCryptoError({
          reason: "encryption_failed",
          detail: err.message,
        }),
    ),
  );

  return {
    keyVersion: params.keyVersion,
    iv: Base64.encode(iv),
    ciphertext: Base64.encode(sealed),
  } satisfies EncryptedCredentialEnvelope;
});

export const decryptCredential = Effect.fn("iris.crypto.decryptCredential")(function* (params: {
  readonly accountId: string;
  readonly envelope: EncryptedCredentialEnvelope;
  readonly keys: CredentialKeyLookup;
}) {
  if (params.accountId.length === 0) {
    return yield* new CredentialCryptoError({
      reason: "invalid_account_id",
      detail: "accountId must be non-empty",
    });
  }
  if (!Number.isInteger(params.envelope.keyVersion) || params.envelope.keyVersion < 1) {
    return yield* new CredentialCryptoError({
      reason: "invalid_envelope",
      detail: `Envelope keyVersion must be a positive integer, got ${params.envelope.keyVersion}`,
    });
  }

  const keyBytes = resolveKeyForVersion(params.keys, params.envelope.keyVersion);
  if (!keyBytes) {
    return yield* new CredentialCryptoError({
      reason: "unknown_key_version",
      detail: `No credential key available for version ${params.envelope.keyVersion}`,
    });
  }

  const decodedIv = Base64.decode(params.envelope.iv);
  if (Result.isFailure(decodedIv) || decodedIv.success.byteLength !== AES_GCM_IV_BYTES) {
    return yield* new CredentialCryptoError({
      reason: "invalid_envelope",
      detail: `Envelope IV must be base64-encoded ${AES_GCM_IV_BYTES} bytes`,
    });
  }

  const decodedCiphertext = Base64.decode(params.envelope.ciphertext);
  if (
    Result.isFailure(decodedCiphertext) ||
    decodedCiphertext.success.byteLength < AES_GCM_TAG_BYTES
  ) {
    return yield* new CredentialCryptoError({
      reason: "invalid_envelope",
      detail: "Envelope ciphertext is not valid base64 or is truncated",
    });
  }

  const aead = yield* Aead.Aead;
  const aeadKey = yield* importAes256GcmKey(keyBytes);
  const aad = buildCredentialAad(params.accountId, params.envelope.keyVersion);

  const opened = yield* aead
    .decrypt(aeadKey, decodedCiphertext.success, { nonce: decodedIv.success, aad })
    .pipe(
      Effect.mapError(
        (cause) =>
          new CredentialCryptoError({
            reason: "decryption_failed",
            detail: `Credential decryption failed: ${cause.message}`,
          }),
      ),
    );

  const plaintext = yield* Effect.try({
    try: () => textDecoder.decode(opened),
    catch: () =>
      new CredentialCryptoError({
        reason: "decryption_failed",
        detail: "Decrypted credential payload is not valid UTF-8",
      }),
  });

  return Redacted.make(plaintext);
});

export const rotateCredentialEnvelope = Effect.fn("iris.crypto.rotateCredentialEnvelope")(
  function* (params: {
    readonly accountId: string;
    readonly envelope: EncryptedCredentialEnvelope;
    readonly keyRing: CredentialKeyRing;
  }) {
    const activeKey = resolveKeyForVersion(params.keyRing.keys, params.keyRing.activeVersion);
    if (!activeKey) {
      return yield* new CredentialCryptoError({
        reason: "unknown_key_version",
        detail: `Active key version ${params.keyRing.activeVersion} is not in keyRing`,
      });
    }
    const plaintext = yield* decryptCredential({
      accountId: params.accountId,
      envelope: params.envelope,
      keys: params.keyRing.keys,
    });
    return yield* encryptCredential({
      accountId: params.accountId,
      plaintext,
      keyVersion: params.keyRing.activeVersion,
      key: activeKey,
    });
  },
);

export const fingerprintCredential = Effect.fn("iris.crypto.fingerprintCredential")(function* (
  secret: Redacted.Redacted<string> | string | Uint8Array,
) {
  const digest = yield* Digest.Digest;
  const bytes =
    secret instanceof Uint8Array
      ? secret
      : textEncoder.encode(Redacted.isRedacted(secret) ? Redacted.value(secret) : secret);
  return yield* digest.digestHex(Digest.sha256, bytes);
});
