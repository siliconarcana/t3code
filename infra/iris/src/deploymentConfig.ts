import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const DNS_LABEL_MAX_LENGTH = 63;

export const IRIS_DEFAULT_ZONE_NAME = "ainslies.us";
export const IRIS_DEFAULT_TUNNEL_ZONE_NAME = "tunnels.ainslies.us";
export const IRIS_PRIMARY_DO_LOCATION_HINT = "enam" as const;

export const IRIS_WORKER_OBSERVABILITY = {
  enabled: true,
  logs: { enabled: true, invocationLogs: false, headSamplingRate: 0.01 },
} as const;

export class IrisPublicDomainLabelTooLongError extends Schema.TaggedError<IrisPublicDomainLabelTooLongError>()(
  "IrisPublicDomainLabelTooLongError",
  {
    stage: Schema.String,
    label: Schema.String,
    maxLength: Schema.Number,
  },
) {
  override get message(): string {
    return `Iris stage '${this.stage}' produces custom domain label '${this.label}' (${this.label.length} characters), exceeding the DNS label limit of ${this.maxLength}.`;
  }
}

function normalizeZoneName(zoneName: string): string {
  return zoneName
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

export function irisStageSlug(stage: string): string {
  return stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function irisResourceNameForStage(baseName: string, stage: string): string {
  const slug = irisStageSlug(stage);
  return slug === "prod" ? baseName : `${baseName}-${slug}`;
}

export const irisPublicDomainForStage = Effect.fn("iris.publicDomainForStage")(function* (
  stage: string,
  zoneName: string = IRIS_DEFAULT_ZONE_NAME,
) {
  const stageSlug = irisStageSlug(stage);
  const label = stageSlug === "prod" ? "iris" : `iris-${stageSlug}`;
  if (label.length > DNS_LABEL_MAX_LENGTH) {
    return yield* new IrisPublicDomainLabelTooLongError({
      stage,
      label,
      maxLength: DNS_LABEL_MAX_LENGTH,
    });
  }
  return `${label}.${normalizeZoneName(zoneName)}`;
});

export const IrisDeploymentConfig = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const zoneName = yield* Config.String("IRIS_ZONE_NAME").pipe(
    Config.withDefault(IRIS_DEFAULT_ZONE_NAME),
  );
  const tunnelZoneName = yield* Config.String("IRIS_TUNNEL_ZONE_NAME").pipe(
    Config.withDefault(IRIS_DEFAULT_TUNNEL_ZONE_NAME),
  );
  const domainOverride = yield* Config.String("IRIS_DOMAIN").pipe(
    Config.option,
    Config.map(
      Option.flatMap((value) => {
        const trimmed = value.trim();
        return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
      }),
    ),
  );
  const publicDomain = Option.isSome(domainOverride)
    ? domainOverride.value
    : yield* irisPublicDomainForStage(stage, zoneName);

  const keycloakIssuer = yield* Config.String("KEYCLOAK_ISSUER").pipe(
    Config.withDefault("https://auth.ainslies.us/realms/ainslies"),
  );
  const keycloakClientId = yield* Config.String("KEYCLOAK_CLIENT_ID").pipe(
    Config.withDefault("iris"),
  );
  const keycloakAudience = Option.getOrUndefined(
    yield* Config.String("KEYCLOAK_AUDIENCE").pipe(
      Config.option,
      Config.map(
        Option.flatMap((value) => {
          const trimmed = value.trim();
          return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
        }),
      ),
    ),
  );
  const keycloakRequiredRole = Option.getOrUndefined(
    yield* Config.String("KEYCLOAK_REQUIRED_ROLE").pipe(
      Config.withDefault("iris-api"),
      Config.map((value) => {
        const trimmed = value.trim();
        return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
      }),
    ),
  );

  return {
    stage,
    zoneName,
    tunnelZoneName,
    publicDomain,
    publicOrigin: `https://${publicDomain}`,
    keycloakIssuer,
    keycloakClientId,
    keycloakAudience,
    keycloakRequiredRole,
  };
});
