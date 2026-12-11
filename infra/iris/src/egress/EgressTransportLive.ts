import type { EgressMode, ProviderId } from "@lathe/iris-contract/status";
import { signEgressRequest } from "@lathe/iris-core/egress/hmac";
import { EgressTransport, EgressTransportError } from "@lathe/iris-core/egress/transport";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

export type EgressFetchFn = (
  input: string | URL | Request,
  init?: RequestInit & { readonly duplex?: "half" },
) => Promise<Response>;

export interface EgressTransportConfig {
  readonly flyShimOrigin: string;
  readonly sharedSecret: Redacted.Redacted<string>;
  readonly resolveMode: (provider: ProviderId) => Effect.Effect<EgressMode>;
  readonly allowedHosts?: ReadonlySet<string>;
  readonly fetcher?: EgressFetchFn;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

function normalizeShimRelayUrl(origin: string): string {
  const trimmed = origin.replace(/\/+$/u, "");
  return trimmed.endsWith("/relay") ? trimmed : `${trimmed}/relay`;
}

function buildForwardedHeaders(
  source: Headers,
  signedHeaders: Readonly<Record<string, string>>,
): Headers {
  const out = new Headers();
  source.forEach((value, key) => {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      out.append(key, value);
    }
  });
  for (const [key, value] of Object.entries(signedHeaders)) {
    out.set(key, value);
  }
  return out;
}

// oxlint-disable-next-line effecttsgo/global-fetch -- Worker egress runtime binds the platform fetch implementation by default.
const defaultFetch: EgressFetchFn = (input, init) => fetch(input, init);

export const makeEgressTransportLayer = (
  config: EgressTransportConfig,
): Layer.Layer<EgressTransport, never, Mac.Mac> =>
  Layer.effect(
    EgressTransport,
    Effect.gen(function* () {
      const mac = yield* Mac.Mac;
      const relayUrl = normalizeShimRelayUrl(config.flyShimOrigin);
      const runFetch = config.fetcher ?? defaultFetch;

      return EgressTransport.of({
        fetch: Effect.fn("iris.egress.fetch")(function* (provider: ProviderId, request: Request) {
          const mode = yield* config.resolveMode(provider);

          if (mode === "direct") {
            return yield* Effect.tryPromise({
              try: () => runFetch(request),
              catch: (cause) =>
                new EgressTransportError({
                  provider,
                  mode,
                  detail: cause instanceof Error ? cause.message : String(cause),
                }),
            });
          }

          const signedHeaders = yield* signEgressRequest({
            method: request.method,
            target: request.url,
            secret: config.sharedSecret,
            ...(config.allowedHosts ? { allowedHosts: config.allowedHosts } : {}),
          }).pipe(
            Effect.provideService(Mac.Mac, mac),
            Effect.mapError(
              (error) =>
                new EgressTransportError({
                  provider,
                  mode,
                  detail: error.message,
                }),
            ),
          );

          const headers = buildForwardedHeaders(request.headers, signedHeaders);
          const hasBody =
            request.body !== null && request.method !== "GET" && request.method !== "HEAD";

          const init: RequestInit & { readonly duplex?: "half" } = {
            method: "POST",
            headers,
            redirect: "manual",
            ...(hasBody ? { body: request.body, duplex: "half" as const } : {}),
          };

          return yield* Effect.tryPromise({
            try: () => runFetch(relayUrl, init),
            catch: (cause) =>
              new EgressTransportError({
                provider,
                mode,
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
          });
        }),
      });
    }),
  );
