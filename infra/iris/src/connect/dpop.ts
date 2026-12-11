import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as JoseError from "effect/jose/JoseError";
import * as Jwk from "effect/jose/Jwk";
import * as Jwt from "effect/jose/Jwt";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const DPOP_TYP = "dpop+jwt";
export const DPOP_ALG = "ES256";
export const DPOP_MAX_CLOCK_SKEW_SECONDS = 300;
const MAX_DPOP_PROOF_BYTES = 16_384;

export const DpopPublicJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String.check(Schema.isNonEmpty()),
  y: Schema.String.check(Schema.isNonEmpty()),
  d: Schema.optionalKey(Schema.Never),
  p: Schema.optionalKey(Schema.Never),
  q: Schema.optionalKey(Schema.Never),
  dp: Schema.optionalKey(Schema.Never),
  dq: Schema.optionalKey(Schema.Never),
  qi: Schema.optionalKey(Schema.Never),
  oth: Schema.optionalKey(Schema.Never),
  k: Schema.optionalKey(Schema.Never),
});
export type DpopPublicJwk = typeof DpopPublicJwk.Type;

export const DpopProofClaims = Schema.Struct({
  htm: Schema.String.check(Schema.isNonEmpty()),
  htu: Schema.String.check(Schema.isNonEmpty()),
  jti: Schema.String.check(Schema.isNonEmpty()),
  iat: Schema.Int,
  ath: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
});
export type DpopProofClaims = typeof DpopProofClaims.Type;

export const DpopFailureCode = Schema.Literals([
  "missing_proof",
  "malformed_proof",
  "key_mismatch",
  "method_mismatch",
  "url_mismatch",
  "access_token_hash_mismatch",
  "time_window",
  "invalid_signature",
  "replayed",
  "invalid_proof",
]);
export type DpopFailureCode = typeof DpopFailureCode.Type;

export class DpopProofError extends Schema.TaggedError<DpopProofError>()("DpopProofError", {
  code: DpopFailureCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return `DPoP proof rejected (${this.code}): ${this.detail}`;
  }
}

export interface VerifiedDpopProof {
  readonly thumbprint: string;
  readonly jti: string;
  readonly iat: number;
  readonly htm: string;
  readonly htu: string;
  readonly ath?: string;
}

export interface DpopReplayStore {
  readonly recordDpopProof: (params: {
    readonly thumbprint: string;
    readonly jti: string;
    readonly iat: number;
    readonly expiresAt: number;
  }) => Effect.Effect<boolean>;
}

const decodeDpopPublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

export function normalizeDpopHtu(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    parsed.hash = "";
    parsed.search = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function isDpopMediaType(typ: string | undefined): boolean {
  if (typ === undefined) return false;
  const normalized = typ.toLowerCase();
  return normalized === DPOP_TYP || normalized === `application/${DPOP_TYP}`;
}

export const computeDpopJwkThumbprint = Effect.fn("iris.connect.dpop.computeThumbprint")(function* (
  jwk: DpopPublicJwk,
) {
  return yield* Jwk.thumbprint(jwk, Digest.sha256).pipe(
    Effect.mapError(
      (cause) =>
        new DpopProofError({
          code: "malformed_proof",
          detail: cause.message,
        }),
    ),
  );
});

export const computeDpopAccessTokenHash = Effect.fn("iris.connect.dpop.computeAccessTokenHash")(
  function* (accessToken: string) {
    const digest = yield* Digest.Digest;
    const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(accessToken));
    return Base64Url.encode(hash);
  },
);

export const createDpopProof = Effect.fn("iris.connect.dpop.createProof")(function* (input: {
  readonly privateKey: Jwk.PrivateKey;
  readonly publicJwk: DpopPublicJwk;
  readonly method: string;
  readonly url: string;
  readonly jti?: string;
  readonly iat?: number;
  readonly accessToken?: string;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const htu = normalizeDpopHtu(input.url);
  if (htu === null) {
    return yield* new DpopProofError({
      code: "url_mismatch",
      detail: "Invalid HTTP target URI for DPoP proof",
    });
  }
  const jti = input.jti ?? (yield* random.uuidV4());
  const iat = input.iat ?? Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  const ath =
    input.accessToken !== undefined
      ? yield* computeDpopAccessTokenHash(input.accessToken)
      : undefined;

  const claims: DpopProofClaims = {
    htm: input.method.toUpperCase(),
    htu,
    jti,
    iat,
    ...(ath !== undefined ? { ath } : {}),
  };

  const token = yield* Jwt.sign(DpopProofClaims, claims, input.privateKey, {
    typ: DPOP_TYP,
    jwk: {
      kty: input.publicJwk.kty,
      crv: input.publicJwk.crv,
      x: input.publicJwk.x,
      y: input.publicJwk.y,
    },
  }).pipe(
    Effect.mapError(
      (cause) =>
        new DpopProofError({
          code: "invalid_proof",
          detail: cause.message,
        }),
    ),
  );
  return Redacted.value(token);
});

export const verifyDpopProof = Effect.fn("iris.connect.dpop.verifyProof")(function* (input: {
  readonly proof: string | null | undefined;
  readonly method: string;
  readonly url: string;
  readonly expectedThumbprint?: string;
  readonly expectedAccessToken?: string;
  readonly maxAgeSeconds?: number;
  readonly nowEpochSeconds?: number;
  readonly replayStore?: DpopReplayStore;
}): Effect.fn.Return<VerifiedDpopProof, DpopProofError, Signature.Signature | Digest.Digest> {
  const rawProof = input.proof?.trim();
  if (!rawProof) {
    return yield* new DpopProofError({
      code: "missing_proof",
      detail: "Missing DPoP proof header",
    });
  }
  if (rawProof.length > MAX_DPOP_PROOF_BYTES) {
    return yield* new DpopProofError({
      code: "malformed_proof",
      detail: "DPoP proof exceeds maximum allowed size",
    });
  }

  const unverified = yield* Jwt.decodeUnverified(rawProof).pipe(
    Effect.mapError(
      (cause) =>
        new DpopProofError({
          code: "malformed_proof",
          detail: `Invalid compact JWS format: ${cause.message}`,
        }),
    ),
  );

  if (unverified.protectedHeader.alg !== DPOP_ALG) {
    return yield* new DpopProofError({
      code: "malformed_proof",
      detail: `Unsupported DPoP algorithm '${unverified.protectedHeader.alg}'`,
    });
  }
  if (!isDpopMediaType(unverified.protectedHeader.typ)) {
    return yield* new DpopProofError({
      code: "malformed_proof",
      detail: "Invalid DPoP typ header",
    });
  }

  const publicJwk = yield* decodeDpopPublicJwk(unverified.protectedHeader["jwk"]).pipe(
    Effect.mapError(
      (cause) =>
        new DpopProofError({
          code: "malformed_proof",
          detail: `Invalid or unsafe public JWK in DPoP header: ${cause.message}`,
        }),
    ),
  );

  const publicKey = yield* Jwk.importPublic(publicJwk, DPOP_ALG).pipe(
    Effect.mapError(
      (cause) =>
        new DpopProofError({
          code: "malformed_proof",
          detail: cause.message,
        }),
    ),
  );

  const verified = yield* Jwt.verify(DpopProofClaims, rawProof, publicKey, {
    typ: DPOP_TYP,
  }).pipe(
    Effect.mapError((cause) => {
      if (JoseError.isJoseError(cause) && cause.reason._tag === "SignatureVerificationFailed") {
        return new DpopProofError({
          code: "invalid_signature",
          detail: "DPoP proof signature verification failed",
        });
      }
      return new DpopProofError({
        code: "malformed_proof",
        detail: cause.message,
      });
    }),
  );

  const thumbprint = yield* computeDpopJwkThumbprint(publicJwk);

  if (input.expectedThumbprint !== undefined && thumbprint !== input.expectedThumbprint) {
    return yield* new DpopProofError({
      code: "key_mismatch",
      detail: "DPoP proof key thumbprint does not match expected binding",
    });
  }

  if (verified.claims.htm.toUpperCase() !== input.method.toUpperCase()) {
    return yield* new DpopProofError({
      code: "method_mismatch",
      detail: `Expected HTTP method ${input.method.toUpperCase()}`,
    });
  }

  const normalizedHtu = normalizeDpopHtu(input.url);
  if (normalizedHtu === null || verified.claims.htu !== normalizedHtu) {
    return yield* new DpopProofError({
      code: "url_mismatch",
      detail: "DPoP htu claim does not match request URI",
    });
  }

  if (input.expectedAccessToken !== undefined) {
    const expectedAth = yield* computeDpopAccessTokenHash(input.expectedAccessToken);
    if (verified.claims.ath !== expectedAth) {
      return yield* new DpopProofError({
        code: "access_token_hash_mismatch",
        detail: "DPoP ath claim does not match bearer access token",
      });
    }
  }

  const nowEpochSeconds =
    input.nowEpochSeconds ?? Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  const maxAgeSeconds = input.maxAgeSeconds ?? DPOP_MAX_CLOCK_SKEW_SECONDS;
  if (Math.abs(nowEpochSeconds - verified.claims.iat) > maxAgeSeconds) {
    return yield* new DpopProofError({
      code: "time_window",
      detail: "DPoP proof iat is outside allowed clock skew window",
    });
  }

  if (input.replayStore !== undefined) {
    const accepted = yield* input.replayStore.recordDpopProof({
      thumbprint,
      jti: verified.claims.jti,
      iat: verified.claims.iat * 1_000,
      expiresAt: (verified.claims.iat + maxAgeSeconds + 1) * 1_000,
    });
    if (!accepted) {
      return yield* new DpopProofError({
        code: "replayed",
        detail: "DPoP proof jti has already been consumed",
      });
    }
  }

  return {
    thumbprint,
    jti: verified.claims.jti,
    iat: verified.claims.iat,
    htm: verified.claims.htm,
    htu: verified.claims.htu,
    ...(verified.claims.ath !== undefined ? { ath: verified.claims.ath } : {}),
  };
});

export const verifyAndConsumeDpopProof = Effect.fn("iris.connect.dpop.verifyAndConsume")(
  function* (input: {
    readonly proof: string | null | undefined;
    readonly method: string;
    readonly url: string;
    readonly replayStore: DpopReplayStore;
    readonly expectedThumbprint?: string;
    readonly expectedAccessToken?: string;
    readonly maxAgeSeconds?: number;
    readonly nowEpochSeconds?: number;
  }) {
    return yield* verifyDpopProof(input);
  },
);
