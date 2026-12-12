import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as JoseError from "effect/jose/JoseError";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { DpopReplayStore } from "./dpop.ts";

export const IRIS_LINK_PROOF_TYP = "lathe-env-link+jwt";
export const IRIS_MINT_REQUEST_TYP = "lathe-cloud-mint+jwt";
export const IRIS_MINT_RESPONSE_TYP = "lathe-env-mint+jwt";
export const IRIS_HEALTH_REQUEST_TYP = "lathe-cloud-health+jwt";
export const IRIS_HEALTH_RESPONSE_TYP = "lathe-env-health+jwt";
export const IRIS_ACTIVITY_PUBLISH_TYP = "lathe-env-activity+jwt";

const DEFAULT_MINT_TTL_SECONDS = 120;
const DEFAULT_MAX_TOKEN_AGE: Duration.Input = "5 minutes";
const DEFAULT_CLOCK_TOLERANCE: Duration.Input = "60 seconds";

export const Ed25519AuthErrorReason = Schema.Literals([
  "invalid_key",
  "sign_failed",
  "invalid_signature",
  "expired",
  "claim_mismatch",
  "replayed",
  "malformed_token",
]);
export type Ed25519AuthErrorReason = typeof Ed25519AuthErrorReason.Type;

export class Ed25519AuthError extends Schema.TaggedError<Ed25519AuthError>()("Ed25519AuthError", {
  operation: Schema.Literals(["import_key", "sign", "verify"]),
  reason: Ed25519AuthErrorReason,
  detail: Schema.String,
  typ: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return `Ed25519 ${this.operation} failed (${this.reason}): ${this.detail}`;
  }
}

export const MintBootstrapRequestClaims = Schema.Struct({
  iss: Schema.String.check(Schema.isNonEmpty()),
  aud: Schema.String.check(Schema.isNonEmpty()),
  sub: Schema.String.check(Schema.isNonEmpty()),
  jti: Schema.String.check(Schema.isNonEmpty()),
  iat: Schema.Int,
  exp: Schema.Int,
  environmentId: Schema.String.check(Schema.isNonEmpty()),
  clientProofKeyThumbprint: Schema.String.check(Schema.isNonEmpty()),
  cnf: Schema.Struct({
    jkt: Schema.String.check(Schema.isNonEmpty()),
  }),
  nonce: Schema.String.check(Schema.isNonEmpty()),
  scope: Schema.Array(Schema.String),
  deviceId: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
});
export type MintBootstrapRequestClaims = typeof MintBootstrapRequestClaims.Type;

export const MintBootstrapResponseClaims = Schema.Struct({
  iss: Schema.String.check(Schema.isNonEmpty()),
  aud: Schema.String.check(Schema.isNonEmpty()),
  sub: Schema.String.check(Schema.isNonEmpty()),
  jti: Schema.String.check(Schema.isNonEmpty()),
  iat: Schema.Int,
  exp: Schema.Int,
  environmentId: Schema.String.check(Schema.isNonEmpty()),
  requestNonce: Schema.String.check(Schema.isNonEmpty()),
  clientProofKeyThumbprint: Schema.String.check(Schema.isNonEmpty()),
  credential: Schema.String.check(Schema.isNonEmpty()),
});
export type MintBootstrapResponseClaims = typeof MintBootstrapResponseClaims.Type;

export const EnvironmentLinkProofClaims = Schema.Struct({
  iss: Schema.String.check(Schema.isNonEmpty()),
  aud: Schema.String.check(Schema.isNonEmpty()),
  sub: Schema.String.check(Schema.isNonEmpty()),
  jti: Schema.String.check(Schema.isNonEmpty()),
  iat: Schema.Int,
  exp: Schema.Int,
  environmentId: Schema.String.check(Schema.isNonEmpty()),
  label: Schema.String.check(Schema.isNonEmpty()),
  endpointHttp: Schema.String.check(Schema.isNonEmpty()),
  endpointWs: Schema.String.check(Schema.isNonEmpty()),
  providerKind: Schema.optionalKey(Schema.Literals(["manual", "cloudflare_tunnel", "lathe_relay"])),
});
export type EnvironmentLinkProofClaims = typeof EnvironmentLinkProofClaims.Type;

export const EnvironmentActivityProofClaims = Schema.Struct({
  iss: Schema.String.check(Schema.isNonEmpty()),
  aud: Schema.String.check(Schema.isNonEmpty()),
  sub: Schema.String.check(Schema.isNonEmpty()),
  jti: Schema.String.check(Schema.isNonEmpty()),
  iat: Schema.Int,
  exp: Schema.Int,
  environmentId: Schema.String.check(Schema.isNonEmpty()),
  threadId: Schema.String.check(Schema.isNonEmpty()),
  stateHash: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
});
export type EnvironmentActivityProofClaims = typeof EnvironmentActivityProofClaims.Type;

export type Ed25519PrivateKeyInput =
  | string
  | Redacted.Redacted<string | Jwk.PrivateJwk>
  | Jwk.PrivateKey;

export type Ed25519PublicKeyInput = string | Jwk.PublicJwk | Jwk.PublicKey;

export function normalizeIssuer(value: string): string {
  return value.trim().replace(/\/+$/u, "");
}

export function environmentIssuer(environmentId: string): string {
  return `lathe-env:${environmentId}`;
}

function normalizePem(value: string): string {
  return value.replace(/\\n/gu, "\n").trim();
}

function isPrivateKey(value: Ed25519PrivateKeyInput): value is Jwk.PrivateKey {
  return (
    typeof value === "object" && value !== null && "_tag" in value && value._tag === "PrivateKey"
  );
}

function isPublicKey(value: Ed25519PublicKeyInput): value is Jwk.PublicKey {
  return (
    typeof value === "object" && value !== null && "_tag" in value && value._tag === "PublicKey"
  );
}

export const generateEd25519KeyPair = (kid?: string) =>
  Jwk.generateKeyPair({ algorithm: "EdDSA", ...(kid !== undefined ? { kid } : {}) });

export const importEd25519PrivateKey = Effect.fn("iris.connect.ed25519.importPrivateKey")(
  function* (input: Ed25519PrivateKeyInput) {
    if (isPrivateKey(input)) {
      if (input.algorithm !== "EdDSA") {
        return yield* new Ed25519AuthError({
          operation: "import_key",
          reason: "invalid_key",
          detail: `Expected EdDSA private key, received ${input.algorithm}`,
        });
      }
      return input;
    }
    if (typeof input === "string") {
      return yield* Jwk.importPkcs8(Redacted.make(normalizePem(input)), "EdDSA").pipe(
        Effect.mapError(
          (cause) =>
            new Ed25519AuthError({
              operation: "import_key",
              reason: "invalid_key",
              detail: cause.message,
            }),
        ),
      );
    }
    const unwrapped = Redacted.value(input);
    if (typeof unwrapped === "string") {
      return yield* Jwk.importPkcs8(Redacted.make(normalizePem(unwrapped)), "EdDSA").pipe(
        Effect.mapError(
          (cause) =>
            new Ed25519AuthError({
              operation: "import_key",
              reason: "invalid_key",
              detail: cause.message,
            }),
        ),
      );
    }
    return yield* Jwk.importPrivate(Redacted.make(unwrapped), "EdDSA").pipe(
      Effect.mapError(
        (cause) =>
          new Ed25519AuthError({
            operation: "import_key",
            reason: "invalid_key",
            detail: cause.message,
          }),
      ),
    );
  },
);

export const importEd25519PublicKey = Effect.fn("iris.connect.ed25519.importPublicKey")(function* (
  input: Ed25519PublicKeyInput,
) {
  if (isPublicKey(input)) {
    if (input.algorithm !== "EdDSA") {
      return yield* new Ed25519AuthError({
        operation: "import_key",
        reason: "invalid_key",
        detail: `Expected EdDSA public key, received ${input.algorithm}`,
      });
    }
    return input;
  }
  if (typeof input === "string") {
    return yield* Jwk.importSpki(normalizePem(input), "EdDSA").pipe(
      Effect.mapError(
        (cause) =>
          new Ed25519AuthError({
            operation: "import_key",
            reason: "invalid_key",
            detail: cause.message,
          }),
      ),
    );
  }
  return yield* Jwk.importPublic(input, "EdDSA").pipe(
    Effect.mapError(
      (cause) =>
        new Ed25519AuthError({
          operation: "import_key",
          reason: "invalid_key",
          detail: cause.message,
        }),
    ),
  );
});

function mapVerifyError(cause: Jwt.JwtError, typ: string): Ed25519AuthError {
  if (JoseError.isJoseError(cause)) {
    if (cause.reason._tag === "SignatureVerificationFailed") {
      return new Ed25519AuthError({
        operation: "verify",
        reason: "invalid_signature",
        detail: cause.message,
        typ,
      });
    }
    if (cause.reason._tag === "ClaimValidationFailed") {
      const reason = cause.reason.reason === "expired" ? "expired" : "claim_mismatch";
      return new Ed25519AuthError({
        operation: "verify",
        reason,
        detail: cause.message,
        typ,
      });
    }
  }
  return new Ed25519AuthError({
    operation: "verify",
    reason: "malformed_token",
    detail: cause.message,
    typ,
  });
}

const randomId = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return yield* random.uuidV4();
});

export const signMintBootstrapRequest = Effect.fn("iris.connect.ed25519.signMintBootstrapRequest")(
  function* (input: {
    readonly privateKey: Ed25519PrivateKeyInput;
    readonly irisIssuer: string;
    readonly userId: string;
    readonly environmentId: string;
    readonly clientProofKeyThumbprint: string;
    readonly deviceId?: string;
    readonly scope?: ReadonlyArray<string>;
    readonly nonce?: string;
    readonly jti?: string;
    readonly ttlSeconds?: number;
  }) {
    if (input.clientProofKeyThumbprint.trim().length === 0) {
      return yield* new Ed25519AuthError({
        operation: "sign",
        reason: "claim_mismatch",
        detail: "clientProofKeyThumbprint must not be empty",
        typ: IRIS_MINT_REQUEST_TYP,
      });
    }
    const key = yield* importEd25519PrivateKey(input.privateKey);
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const exp = iat + (input.ttlSeconds ?? DEFAULT_MINT_TTL_SECONDS);
    const nonce = input.nonce ?? (yield* randomId);
    const jti = input.jti ?? (yield* randomId);

    const claims: MintBootstrapRequestClaims = {
      iss: normalizeIssuer(input.irisIssuer),
      aud: environmentIssuer(input.environmentId),
      sub: input.userId,
      jti,
      iat,
      exp,
      environmentId: input.environmentId,
      clientProofKeyThumbprint: input.clientProofKeyThumbprint,
      cnf: { jkt: input.clientProofKeyThumbprint },
      nonce,
      scope: input.scope ? [...input.scope] : ["environment:connect"],
      ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    };

    const token = yield* Jwt.sign(MintBootstrapRequestClaims, claims, key, {
      typ: IRIS_MINT_REQUEST_TYP,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new Ed25519AuthError({
            operation: "sign",
            reason: "sign_failed",
            detail: cause.message,
            typ: IRIS_MINT_REQUEST_TYP,
          }),
      ),
    );
    return {
      token: Redacted.value(token),
      claims,
    };
  },
);

export const verifyMintBootstrapRequest = Effect.fn(
  "iris.connect.ed25519.verifyMintBootstrapRequest",
)(function* (input: {
  readonly publicKey: Ed25519PublicKeyInput;
  readonly token: string;
  readonly irisIssuer: string;
  readonly environmentId: string;
  readonly expectedThumbprint?: string;
  readonly maxTokenAge?: Duration.Input;
}) {
  const key = yield* importEd25519PublicKey(input.publicKey);
  const verified = yield* Jwt.verify(MintBootstrapRequestClaims, input.token, key, {
    typ: IRIS_MINT_REQUEST_TYP,
    issuer: normalizeIssuer(input.irisIssuer),
    audience: environmentIssuer(input.environmentId),
    maxTokenAge: input.maxTokenAge ?? DEFAULT_MAX_TOKEN_AGE,
    clockTolerance: DEFAULT_CLOCK_TOLERANCE,
  }).pipe(Effect.mapError((cause) => mapVerifyError(cause, IRIS_MINT_REQUEST_TYP)));

  const { claims } = verified;
  if (
    claims.environmentId !== input.environmentId ||
    claims.cnf.jkt !== claims.clientProofKeyThumbprint ||
    (input.expectedThumbprint !== undefined &&
      claims.clientProofKeyThumbprint !== input.expectedThumbprint)
  ) {
    return yield* new Ed25519AuthError({
      operation: "verify",
      reason: "claim_mismatch",
      detail: "Mint bootstrap request claims do not match environment or DPoP binding",
      typ: IRIS_MINT_REQUEST_TYP,
    });
  }

  return claims;
});

export const signMintBootstrapResponse = Effect.fn(
  "iris.connect.ed25519.signMintBootstrapResponse",
)(function* (input: {
  readonly privateKey: Ed25519PrivateKeyInput;
  readonly irisIssuer: string;
  readonly environmentId: string;
  readonly requestNonce: string;
  readonly clientProofKeyThumbprint: string;
  readonly credential: string;
  readonly ttlSeconds?: number;
}) {
  const key = yield* importEd25519PrivateKey(input.privateKey);
  const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  const exp = iat + (input.ttlSeconds ?? DEFAULT_MINT_TTL_SECONDS);
  const jti = yield* randomId;

  const claims: MintBootstrapResponseClaims = {
    iss: environmentIssuer(input.environmentId),
    aud: normalizeIssuer(input.irisIssuer),
    sub: input.environmentId,
    jti,
    iat,
    exp,
    environmentId: input.environmentId,
    requestNonce: input.requestNonce,
    clientProofKeyThumbprint: input.clientProofKeyThumbprint,
    credential: input.credential,
  };

  const token = yield* Jwt.sign(MintBootstrapResponseClaims, claims, key, {
    typ: IRIS_MINT_RESPONSE_TYP,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new Ed25519AuthError({
          operation: "sign",
          reason: "sign_failed",
          detail: cause.message,
          typ: IRIS_MINT_RESPONSE_TYP,
        }),
    ),
  );
  return Redacted.value(token);
});

export const verifyMintBootstrapResponse = Effect.fn(
  "iris.connect.ed25519.verifyMintBootstrapResponse",
)(function* (input: {
  readonly environmentPublicKeys: ReadonlyArray<Ed25519PublicKeyInput>;
  readonly token: string;
  readonly irisIssuer: string;
  readonly environmentId: string;
  readonly requestNonce: string;
  readonly clientProofKeyThumbprint: string;
}) {
  if (input.environmentPublicKeys.length === 0) {
    return yield* new Ed25519AuthError({
      operation: "verify",
      reason: "invalid_key",
      detail: "No environment public keys provided",
      typ: IRIS_MINT_RESPONSE_TYP,
    });
  }

  let lastError: Ed25519AuthError | undefined;
  for (const candidate of input.environmentPublicKeys) {
    const key = yield* importEd25519PublicKey(candidate);
    const attempt = yield* Jwt.verify(MintBootstrapResponseClaims, input.token, key, {
      typ: IRIS_MINT_RESPONSE_TYP,
      issuer: environmentIssuer(input.environmentId),
      audience: normalizeIssuer(input.irisIssuer),
      maxTokenAge: DEFAULT_MAX_TOKEN_AGE,
      clockTolerance: DEFAULT_CLOCK_TOLERANCE,
    }).pipe(
      Effect.mapError((cause) => mapVerifyError(cause, IRIS_MINT_RESPONSE_TYP)),
      Effect.option,
    );
    if (Option.isSome(attempt)) {
      const { claims } = attempt.value;
      if (
        claims.environmentId !== input.environmentId ||
        claims.sub !== input.environmentId ||
        claims.requestNonce !== input.requestNonce ||
        claims.clientProofKeyThumbprint !== input.clientProofKeyThumbprint
      ) {
        return yield* new Ed25519AuthError({
          operation: "verify",
          reason: "claim_mismatch",
          detail: "Mint response claims do not match request nonce or DPoP thumbprint",
          typ: IRIS_MINT_RESPONSE_TYP,
        });
      }
      return claims;
    }
    lastError = new Ed25519AuthError({
      operation: "verify",
      reason: "invalid_signature",
      detail: "Mint response signature did not match any active environment public key",
      typ: IRIS_MINT_RESPONSE_TYP,
    });
  }
  return yield* (
    lastError ??
    new Ed25519AuthError({
      operation: "verify",
      reason: "invalid_signature",
      detail: "Mint response verification failed",
      typ: IRIS_MINT_RESPONSE_TYP,
    })
  );
});

export const signEnvironmentLinkProof = Effect.fn("iris.connect.ed25519.signEnvironmentLinkProof")(
  function* (input: {
    readonly privateKey: Ed25519PrivateKeyInput;
    readonly irisIssuer: string;
    readonly environmentId: string;
    readonly label: string;
    readonly endpointHttp: string;
    readonly endpointWs: string;
    readonly providerKind?: "manual" | "cloudflare_tunnel" | "lathe_relay";
    readonly ttlSeconds?: number;
  }) {
    const key = yield* importEd25519PrivateKey(input.privateKey);
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const exp = iat + (input.ttlSeconds ?? DEFAULT_MINT_TTL_SECONDS);
    const jti = yield* randomId;

    const claims: EnvironmentLinkProofClaims = {
      iss: environmentIssuer(input.environmentId),
      aud: normalizeIssuer(input.irisIssuer),
      sub: input.environmentId,
      jti,
      iat,
      exp,
      environmentId: input.environmentId,
      label: input.label,
      endpointHttp: input.endpointHttp,
      endpointWs: input.endpointWs,
      ...(input.providerKind !== undefined ? { providerKind: input.providerKind } : {}),
    };

    const token = yield* Jwt.sign(EnvironmentLinkProofClaims, claims, key, {
      typ: IRIS_LINK_PROOF_TYP,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new Ed25519AuthError({
            operation: "sign",
            reason: "sign_failed",
            detail: cause.message,
            typ: IRIS_LINK_PROOF_TYP,
          }),
      ),
    );
    return Redacted.value(token);
  },
);

export const verifyEnvironmentLinkProof = Effect.fn(
  "iris.connect.ed25519.verifyEnvironmentLinkProof",
)(function* (input: {
  readonly publicKey: Ed25519PublicKeyInput;
  readonly token: string;
  readonly irisIssuer: string;
  readonly environmentId: string;
  readonly expectedEndpointHttp?: string;
  readonly expectedEndpointWs?: string;
  readonly replayStore?: DpopReplayStore;
}) {
  const key = yield* importEd25519PublicKey(input.publicKey);
  const verified = yield* Jwt.verify(EnvironmentLinkProofClaims, input.token, key, {
    typ: IRIS_LINK_PROOF_TYP,
    issuer: environmentIssuer(input.environmentId),
    audience: normalizeIssuer(input.irisIssuer),
    maxTokenAge: DEFAULT_MAX_TOKEN_AGE,
    clockTolerance: DEFAULT_CLOCK_TOLERANCE,
  }).pipe(Effect.mapError((cause) => mapVerifyError(cause, IRIS_LINK_PROOF_TYP)));

  const { claims } = verified;
  if (
    claims.environmentId !== input.environmentId ||
    claims.sub !== input.environmentId ||
    (input.expectedEndpointHttp !== undefined &&
      claims.endpointHttp !== input.expectedEndpointHttp) ||
    (input.expectedEndpointWs !== undefined && claims.endpointWs !== input.expectedEndpointWs)
  ) {
    return yield* new Ed25519AuthError({
      operation: "verify",
      reason: "claim_mismatch",
      detail: "Environment link proof claims do not match link request",
      typ: IRIS_LINK_PROOF_TYP,
    });
  }

  if (input.replayStore !== undefined) {
    const thumbprint = yield* computeEnvironmentReplayNamespace(
      "env-link",
      input.environmentId,
      key,
    );
    const accepted = yield* input.replayStore.recordDpopProof({
      thumbprint,
      jti: claims.jti,
      iat: claims.iat * 1_000,
      expiresAt: claims.exp * 1_000,
    });
    if (!accepted) {
      return yield* new Ed25519AuthError({
        operation: "verify",
        reason: "replayed",
        detail: "Environment link proof nonce has already been consumed",
        typ: IRIS_LINK_PROOF_TYP,
      });
    }
  }

  return claims;
});

const computeEnvironmentReplayNamespace = Effect.fn("iris.connect.ed25519.computeReplayNamespace")(
  function* (prefix: string, environmentId: string, key: Jwk.PublicKey) {
    const digest = yield* Digest.Digest;
    const keyThumbprint = yield* Jwk.thumbprint(key, Digest.sha256).pipe(
      Effect.mapError(
        (cause) =>
          new Ed25519AuthError({
            operation: "verify",
            reason: "invalid_key",
            detail: cause.message,
          }),
      ),
    );
    const hash = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(`${prefix}:${environmentId}:${keyThumbprint}`),
    );
    return `${prefix}:${Base64Url.encode(hash)}`;
  },
);

export const signEnvironmentActivityProof = Effect.fn(
  "iris.connect.ed25519.signEnvironmentActivityProof",
)(function* (input: {
  readonly privateKey: Ed25519PrivateKeyInput;
  readonly irisIssuer: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly stateHash?: string;
  readonly ttlSeconds?: number;
}) {
  const key = yield* importEd25519PrivateKey(input.privateKey);
  const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  const exp = iat + (input.ttlSeconds ?? DEFAULT_MINT_TTL_SECONDS);
  const jti = yield* randomId;

  const claims: EnvironmentActivityProofClaims = {
    iss: environmentIssuer(input.environmentId),
    aud: normalizeIssuer(input.irisIssuer),
    sub: input.environmentId,
    jti,
    iat,
    exp,
    environmentId: input.environmentId,
    threadId: input.threadId,
    ...(input.stateHash !== undefined ? { stateHash: input.stateHash } : {}),
  };

  const token = yield* Jwt.sign(EnvironmentActivityProofClaims, claims, key, {
    typ: IRIS_ACTIVITY_PUBLISH_TYP,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new Ed25519AuthError({
          operation: "sign",
          reason: "sign_failed",
          detail: cause.message,
          typ: IRIS_ACTIVITY_PUBLISH_TYP,
        }),
    ),
  );
  return Redacted.value(token);
});

export const verifyEnvironmentActivityProof = Effect.fn(
  "iris.connect.ed25519.verifyEnvironmentActivityProof",
)(function* (input: {
  readonly publicKey: Ed25519PublicKeyInput;
  readonly token: string;
  readonly irisIssuer: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly expectedStateHash?: string;
  readonly replayStore?: DpopReplayStore;
}) {
  const key = yield* importEd25519PublicKey(input.publicKey);
  const verified = yield* Jwt.verify(EnvironmentActivityProofClaims, input.token, key, {
    typ: IRIS_ACTIVITY_PUBLISH_TYP,
    issuer: environmentIssuer(input.environmentId),
    audience: normalizeIssuer(input.irisIssuer),
    maxTokenAge: DEFAULT_MAX_TOKEN_AGE,
    clockTolerance: DEFAULT_CLOCK_TOLERANCE,
  }).pipe(Effect.mapError((cause) => mapVerifyError(cause, IRIS_ACTIVITY_PUBLISH_TYP)));

  const { claims } = verified;
  if (
    claims.environmentId !== input.environmentId ||
    claims.sub !== input.environmentId ||
    claims.threadId !== input.threadId ||
    (input.expectedStateHash !== undefined && claims.stateHash !== input.expectedStateHash)
  ) {
    return yield* new Ed25519AuthError({
      operation: "verify",
      reason: "claim_mismatch",
      detail: "Environment activity proof claims do not match environment, thread, or state hash",
      typ: IRIS_ACTIVITY_PUBLISH_TYP,
    });
  }

  if (input.replayStore !== undefined) {
    const thumbprint = yield* computeEnvironmentReplayNamespace(
      "env-publish",
      input.environmentId,
      key,
    );
    const accepted = yield* input.replayStore.recordDpopProof({
      thumbprint,
      jti: claims.jti,
      iat: claims.iat * 1_000,
      expiresAt: claims.exp * 1_000,
    });
    if (!accepted) {
      return yield* new Ed25519AuthError({
        operation: "verify",
        reason: "replayed",
        detail: "Environment activity proof nonce has already been consumed",
        typ: IRIS_ACTIVITY_PUBLISH_TYP,
      });
    }
  }

  return claims;
});
