import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

export interface OtlpExporterConfig {
  readonly endpoint: string;
  readonly authHeader?: string | undefined;
  readonly serviceName: string;
  readonly serviceStage: string;
}

export interface IrisSpanInput {
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly statusOk: boolean;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function toOtlpAttributes(
  attrs: Readonly<Record<string, string | number | boolean>>,
): ReadonlyArray<unknown> {
  return Object.entries(attrs).map(([key, value]) => {
    if (typeof value === "boolean") return { key, value: { boolValue: value } };
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  });
}

/**
 * Best-effort OTLP/HTTP JSON trace exporter for Cloudflare Workers waitUntil().
 * Bounded to 2s and silently ignores network errors so observability never affects proxying.
 */
export const exportOtlpSpan = Effect.fn("iris.o11y.exportOtlpSpan")(function* (
  config: OtlpExporterConfig,
  span: IrisSpanInput,
) {
  const rng = yield* SecureRandom.SecureRandom;
  const traceId = Hex.encode(yield* rng.randomBytes(16));
  const spanId = Hex.encode(yield* rng.randomBytes(8));

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: toOtlpAttributes({
            "service.name": config.serviceName,
            "deployment.environment": config.serviceStage,
          }),
        },
        scopeSpans: [
          {
            scope: { name: "@lathe/iris" },
            spans: [
              {
                traceId,
                spanId,
                name: span.name,
                kind: 2,
                startTimeUnixNano: String(span.startMs * 1_000_000),
                endTimeUnixNano: String(Math.max(span.startMs, span.endMs) * 1_000_000),
                attributes: toOtlpAttributes(span.attributes),
                status: { code: span.statusOk ? 1 : 2 },
              },
            ],
          },
        ],
      },
    ],
  };

  const url = `${config.endpoint.replace(/\/+$/u, "")}/v1/traces`;
  const client = yield* HttpClient.HttpClient;
  let req = HttpClientRequest.post(url).pipe(
    HttpClientRequest.setHeader("content-type", "application/json"),
    HttpClientRequest.bodyText(encodeUnknownJson(payload), "application/json"),
  );
  if (config.authHeader) {
    req = HttpClientRequest.setHeader(req, "authorization", config.authHeader);
  }

  yield* client.execute(req).pipe(Effect.timeoutOption(Duration.seconds(2)), Effect.ignore);
});
