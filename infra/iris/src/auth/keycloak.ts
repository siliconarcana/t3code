import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const MAX_BEARER_TOKEN_BYTES = 16_384;

export const KeycloakAuthErrorReason = Schema.Literals([
  "missing_token",
  "token_too_large",
  "invalid_token",
  "missing_role",
]);
export type KeycloakAuthErrorReason = typeof KeycloakAuthErrorReason.Type;

export class KeycloakAuthError extends Schema.TaggedError<KeycloakAuthError>()(
  "KeycloakAuthError",
  {
    reason: KeycloakAuthErrorReason,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const KeycloakTokenClaims = Schema.Struct({
  sub: Schema.String,
  preferred_username: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.String),
  azp: Schema.optionalKey(Schema.String),
  realm_access: Schema.optionalKey(
    Schema.Struct({
      roles: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});
export type KeycloakTokenClaims = typeof KeycloakTokenClaims.Type;

export interface KeycloakPrincipal {
  readonly subject: string;
  readonly identity: string;
  readonly email?: string;
  readonly clientId?: string;
  readonly roles: ReadonlyArray<string>;
}

export interface KeycloakVerifierConfig {
  readonly issuer: string;
  readonly audience?: string;
  readonly requiredRole?: string;
  readonly allowedRoles?: ReadonlyArray<string>;
  readonly clockToleranceSeconds?: number;
}

export class KeycloakAuth extends Context.Service<
  KeycloakAuth,
  {
    readonly verifyBearerToken: (
      rawToken: string,
    ) => Effect.Effect<KeycloakPrincipal, KeycloakAuthError>;
    readonly verifyAuthorizationHeader: (
      authorizationHeader: string | null | undefined,
    ) => Effect.Effect<KeycloakPrincipal, KeycloakAuthError>;
  }
>()("@lathe/iris/auth/keycloak/KeycloakAuth") {}

export function keycloakJwksUrl(issuer: string): string {
  const normalized = issuer.replace(/\/+$/u, "");
  return `${normalized}/protocol/openid-connect/certs`;
}

export function extractBearerToken(authorizationHeader: string | null | undefined): string | null {
  if (!authorizationHeader) return null;
  const trimmed = authorizationHeader.trim();
  if (trimmed.length < 8) return null;
  if (trimmed.slice(0, 7).toLowerCase() !== "bearer ") return null;
  const token = trimmed.slice(7).trim();
  return token.length > 0 ? token : null;
}

export function extractRequestToken(
  request: Request,
  options?: { readonly allowQueryToken?: boolean },
): string | null {
  const bearer = extractBearerToken(request.headers.get("authorization"));
  if (bearer !== null) return bearer;
  const apiKey = request.headers.get("x-api-key")?.trim();
  if (apiKey && apiKey.length > 0) return apiKey;
  if (options?.allowQueryToken) {
    const queryToken = new URL(request.url).searchParams.get("token")?.trim();
    if (queryToken && queryToken.length > 0) return queryToken;
  }
  return null;
}

export const makeKeycloakAuthLayer = (
  config: KeycloakVerifierConfig,
): Layer.Layer<KeycloakAuth, never, Jwks.Jwks | Signature.Signature> =>
  Layer.effect(
    KeycloakAuth,
    Effect.gen(function* () {
      const jwks = yield* Jwks.Jwks;
      const signature = yield* Signature.Signature;

      const verifyBearerToken = Effect.fn("iris.auth.keycloak.verifyBearerToken")(function* (
        rawToken: string,
      ) {
        const token = rawToken.trim();
        if (token.length === 0) {
          return yield* new KeycloakAuthError({
            reason: "missing_token",
            detail: "Bearer token is empty",
          });
        }
        if (token.length > MAX_BEARER_TOKEN_BYTES) {
          return yield* new KeycloakAuthError({
            reason: "token_too_large",
            detail: "Bearer token exceeds maximum allowed length",
          });
        }

        const verified = yield* Jwt.verifyWithKeySet(KeycloakTokenClaims, token, {
          algorithms: ["RS256", "PS256", "ES256", "EdDSA"],
          issuer: config.issuer,
          ...(config.audience ? { audience: config.audience } : {}),
          clockTolerance: `${config.clockToleranceSeconds ?? 15} seconds`,
          requiredClaims: ["sub", "exp"],
        }).pipe(
          Effect.provideService(Jwks.Jwks, jwks),
          Effect.provideService(Signature.Signature, signature),
          Effect.mapError(
            (error) =>
              new KeycloakAuthError({
                reason: "invalid_token",
                detail: error.message,
              }),
          ),
        );

        const roles = verified.claims.realm_access?.roles ?? [];
        if (config.requiredRole && !roles.includes(config.requiredRole)) {
          return yield* new KeycloakAuthError({
            reason: "missing_role",
            detail: `Token lacks required realm role '${config.requiredRole}'`,
          });
        }
        if (
          config.allowedRoles &&
          config.allowedRoles.length > 0 &&
          !config.allowedRoles.some((allowed) => roles.includes(allowed))
        ) {
          return yield* new KeycloakAuthError({
            reason: "missing_role",
            detail: `Token lacks any allowed realm role (${config.allowedRoles.join(", ")})`,
          });
        }

        const identity =
          verified.claims.preferred_username ??
          verified.claims.email ??
          verified.claims.azp ??
          verified.claims.sub;

        const principal: KeycloakPrincipal = {
          subject: verified.claims.sub,
          identity,
          ...(verified.claims.email !== undefined ? { email: verified.claims.email } : {}),
          ...(verified.claims.azp !== undefined ? { clientId: verified.claims.azp } : {}),
          roles,
        };
        return principal;
      });

      const verifyAuthorizationHeader = Effect.fn("iris.auth.keycloak.verifyAuthorizationHeader")(
        function* (authorizationHeader: string | null | undefined) {
          const token = extractBearerToken(authorizationHeader);
          if (token === null) {
            return yield* new KeycloakAuthError({
              reason: "missing_token",
              detail: "Missing or malformed Authorization: Bearer header",
            });
          }
          return yield* verifyBearerToken(token);
        },
      );

      return KeycloakAuth.of({
        verifyBearerToken,
        verifyAuthorizationHeader,
      });
    }),
  );
