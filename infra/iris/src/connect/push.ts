import * as Clock from "effect/Clock";
import * as Mac from "effect/crypto/Mac";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const PUSH_JOB_MAX_AGE_MS = 10 * 60 * 1_000;
export const PUSH_JOB_SIGNING_ALGORITHM = "hmac-sha256";
const FCM_DATA_MAX_BYTES = 3_800;

export const AgentAwarenessPhase = Schema.Literals([
  "working",
  "waiting_approval",
  "waiting_input",
  "completed",
  "failed",
]);
export type AgentAwarenessPhase = typeof AgentAwarenessPhase.Type;

export const ApnsDeliveryKind = Schema.Literals([
  "live_activity_update",
  "live_activity_end",
  "push_notification",
]);
export type ApnsDeliveryKind = typeof ApnsDeliveryKind.Type;

export const ApnsNotificationPayload = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  environmentId: Schema.String,
  threadId: Schema.String,
  deepLink: Schema.String,
  phase: Schema.optionalKey(AgentAwarenessPhase),
  updatedAt: Schema.optionalKey(Schema.String),
});
export type ApnsNotificationPayload = typeof ApnsNotificationPayload.Type;

export const ApnsLiveActivityAlert = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
});
export type ApnsLiveActivityAlert = typeof ApnsLiveActivityAlert.Type;

export const ApnsActivityItem = Schema.Struct({
  threadId: Schema.String,
  environmentId: Schema.String,
  phase: AgentAwarenessPhase,
  status: Schema.String,
  threadTitle: Schema.String,
  projectTitle: Schema.String,
  deepLink: Schema.String,
  updatedAt: Schema.String,
});
export type ApnsActivityItem = typeof ApnsActivityItem.Type;

export const ApnsActivityAggregate = Schema.Struct({
  activeCount: Schema.Int,
  attentionCount: Schema.Int,
  updatedAt: Schema.String,
  activities: Schema.Array(ApnsActivityItem),
});
export type ApnsActivityAggregate = typeof ApnsActivityAggregate.Type;

export const ApnsDeliveryJob = Schema.Struct({
  version: Schema.Literal(1),
  jobId: Schema.String.check(Schema.isNonEmpty()),
  kind: ApnsDeliveryKind,
  target: Schema.Struct({
    userId: Schema.String.check(Schema.isNonEmpty()),
    deviceId: Schema.String.check(Schema.isNonEmpty()),
    token: Schema.String.check(Schema.isNonEmpty()),
    bundleId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    apsEnvironment: Schema.optionalKey(Schema.NullOr(Schema.Literals(["sandbox", "production"]))),
  }),
  aggregate: Schema.NullOr(ApnsActivityAggregate),
  notification: Schema.NullOr(ApnsNotificationPayload),
  alert: Schema.optionalKey(Schema.NullOr(ApnsLiveActivityAlert)),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});
export type ApnsDeliveryJob = typeof ApnsDeliveryJob.Type;

export const SignedApnsDeliveryJob = Schema.Struct({
  algorithm: Schema.Literal(PUSH_JOB_SIGNING_ALGORITHM),
  payload: ApnsDeliveryJob,
  signature: Schema.String.check(Schema.isNonEmpty()),
});
export type SignedApnsDeliveryJob = typeof SignedApnsDeliveryJob.Type;

export const FcmDeliveryKind = Schema.Literals(["activity_sync", "push_notification"]);
export type FcmDeliveryKind = typeof FcmDeliveryKind.Type;

export const FcmNotificationPayload = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
});
export type FcmNotificationPayload = typeof FcmNotificationPayload.Type;

export const FcmDeliveryJob = Schema.Struct({
  version: Schema.Literal(1),
  jobId: Schema.String.check(Schema.isNonEmpty()),
  kind: FcmDeliveryKind,
  target: Schema.Struct({
    userId: Schema.String.check(Schema.isNonEmpty()),
    deviceId: Schema.String.check(Schema.isNonEmpty()),
    token: Schema.String.check(Schema.isNonEmpty()),
    appVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  data: Schema.Record(Schema.String, Schema.String),
  notification: Schema.optionalKey(Schema.NullOr(FcmNotificationPayload)),
  collapseKey: Schema.optionalKey(Schema.String),
  ttlSeconds: Schema.optionalKey(Schema.Int),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});
export type FcmDeliveryJob = typeof FcmDeliveryJob.Type;

export const SignedFcmDeliveryJob = Schema.Struct({
  algorithm: Schema.Literal(PUSH_JOB_SIGNING_ALGORITHM),
  payload: FcmDeliveryJob,
  signature: Schema.String.check(Schema.isNonEmpty()),
});
export type SignedFcmDeliveryJob = typeof SignedFcmDeliveryJob.Type;

export const PushJobValidationReason = Schema.Literals([
  "schema_invalid",
  "shape_invalid",
  "time_window_invalid",
  "expired",
  "invalid_signature",
]);
export type PushJobValidationReason = typeof PushJobValidationReason.Type;

export class PushJobValidationError extends Schema.TaggedError<PushJobValidationError>()(
  "PushJobValidationError",
  {
    provider: Schema.Literals(["apns", "fcm"]),
    reason: PushJobValidationReason,
    detail: Schema.String,
    jobId: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return `${this.provider.toUpperCase()} push job validation failed (${this.reason}): ${this.detail}`;
  }
}

export class PushDeliveryError extends Schema.TaggedError<PushDeliveryError>()(
  "PushDeliveryError",
  {
    provider: Schema.Literals(["apns", "fcm"]),
    retryable: Schema.Boolean,
    reason: Schema.String,
    statusCode: Schema.optionalKey(Schema.Int),
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return `${this.provider.toUpperCase()} delivery failed (${this.reason}${this.retryable ? ", retryable" : ", permanent"})`;
  }
}

export interface QueueMessage<T = unknown> {
  readonly id: string;
  readonly body: T;
  readonly ack: () => void;
  readonly retry: () => void;
}

export interface PushBatchResult {
  readonly acked: number;
  readonly retried: number;
  readonly dropped: number;
}

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeApnsJob = Schema.decodeUnknownEffect(ApnsDeliveryJob);
const decodeSignedApnsJob = Schema.decodeUnknownEffect(SignedApnsDeliveryJob);
const decodeFcmJob = Schema.decodeUnknownEffect(FcmDeliveryJob);
const decodeSignedFcmJob = Schema.decodeUnknownEffect(SignedFcmDeliveryJob);

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === "object" && value !== null) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = Reflect.get(value, key);
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(encodeJsonString(canonicalize(value)));
}

function validateTimeWindow(
  provider: "apns" | "fcm",
  jobId: string,
  createdAtRaw: string,
  expiresAtRaw: string,
  nowMs: number,
): PushJobValidationError | null {
  const createdAt = DateTime.make(createdAtRaw);
  const expiresAt = DateTime.make(expiresAtRaw);
  if (Option.isNone(createdAt) || Option.isNone(expiresAt)) {
    return new PushJobValidationError({
      provider,
      reason: "time_window_invalid",
      detail: "Invalid ISO timestamp in createdAt or expiresAt",
      jobId,
    });
  }
  const createdMs = createdAt.value.epochMilliseconds;
  const expiresMs = expiresAt.value.epochMilliseconds;
  if (expiresMs <= createdMs || expiresMs - createdMs > PUSH_JOB_MAX_AGE_MS) {
    return new PushJobValidationError({
      provider,
      reason: "time_window_invalid",
      detail: "Push job TTL must be positive and at most 10 minutes",
      jobId,
    });
  }
  if (expiresMs <= nowMs) {
    return new PushJobValidationError({
      provider,
      reason: "expired",
      detail: `Push job expired at ${expiresAtRaw}`,
      jobId,
    });
  }
  return null;
}

function validateApnsJobShape(job: ApnsDeliveryJob): PushJobValidationError | null {
  switch (job.kind) {
    case "live_activity_update":
      if (job.aggregate === null) {
        return new PushJobValidationError({
          provider: "apns",
          reason: "shape_invalid",
          detail: "live_activity_update requires aggregate payload",
          jobId: job.jobId,
        });
      }
      if (job.notification !== null) {
        return new PushJobValidationError({
          provider: "apns",
          reason: "shape_invalid",
          detail: "live_activity_update must not carry push notification payload",
          jobId: job.jobId,
        });
      }
      return null;
    case "live_activity_end":
      if (job.notification !== null) {
        return new PushJobValidationError({
          provider: "apns",
          reason: "shape_invalid",
          detail: "live_activity_end must not carry push notification payload",
          jobId: job.jobId,
        });
      }
      return null;
    case "push_notification":
      if (job.notification === null) {
        return new PushJobValidationError({
          provider: "apns",
          reason: "shape_invalid",
          detail: "push_notification requires notification payload",
          jobId: job.jobId,
        });
      }
      if (job.aggregate !== null) {
        return new PushJobValidationError({
          provider: "apns",
          reason: "shape_invalid",
          detail: "push_notification must not carry aggregate state",
          jobId: job.jobId,
        });
      }
      return null;
  }
}

export function fitFcmData(input: Readonly<Record<string, string>>): Record<string, string> {
  const data: Record<string, string> = { ...input };
  const encoder = new TextEncoder();
  const textKeys = Object.keys(data).filter(
    (key) => key.endsWith("_body") || key.endsWith("_title") || key.startsWith("activity_line_"),
  );
  while (encoder.encode(encodeJsonString(data)).length > FCM_DATA_MAX_BYTES) {
    const key = textKeys.sort(
      (a, b) => encoder.encode(data[b] ?? "").length - encoder.encode(data[a] ?? "").length,
    )[0];
    if (!key) break;
    const current = data[key] ?? "";
    if (current.length <= 8) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    const characters = Array.from(current);
    if (characters.length <= 5) {
      textKeys.splice(textKeys.indexOf(key), 1);
      continue;
    }
    data[key] =
      characters
        .slice(0, Math.floor(characters.length * 0.8))
        .join("")
        .trimEnd() + "...";
  }
  return data;
}

const hmacKey = (secret: Redacted.Redacted<string>) =>
  Mac.key(Mac.hmacSha256, new TextEncoder().encode(Redacted.value(secret)));

export const signApnsDeliveryJob = Effect.fn("iris.connect.push.signApnsJob")(function* (input: {
  readonly secret: Redacted.Redacted<string>;
  readonly payload: ApnsDeliveryJob;
}) {
  const mac = yield* Mac.Mac;
  const sig = yield* hmacKey(input.secret).pipe(
    Effect.flatMap((key) => mac.sign(key, canonicalBytes(input.payload))),
    Effect.orDie,
  );
  return {
    algorithm: PUSH_JOB_SIGNING_ALGORITHM,
    payload: input.payload,
    signature: Base64Url.encode(sig),
  } satisfies SignedApnsDeliveryJob;
});

export const signFcmDeliveryJob = Effect.fn("iris.connect.push.signFcmJob")(function* (input: {
  readonly secret: Redacted.Redacted<string>;
  readonly payload: FcmDeliveryJob;
}) {
  const mac = yield* Mac.Mac;
  const sig = yield* hmacKey(input.secret).pipe(
    Effect.flatMap((key) => mac.sign(key, canonicalBytes(input.payload))),
    Effect.orDie,
  );
  return {
    algorithm: PUSH_JOB_SIGNING_ALGORITHM,
    payload: input.payload,
    signature: Base64Url.encode(sig),
  } satisfies SignedFcmDeliveryJob;
});

export const decodeAndValidateApnsJob = Effect.fn("iris.connect.push.decodeApnsJob")(function* (
  raw: unknown,
  options: {
    readonly secret?: Redacted.Redacted<string>;
    readonly nowMs?: number;
  } = {},
) {
  const nowMs = options.nowMs ?? (yield* Clock.currentTimeMillis);
  let payload: ApnsDeliveryJob;

  if (options.secret !== undefined) {
    const signed = yield* decodeSignedApnsJob(raw).pipe(
      Effect.mapError(
        (cause) =>
          new PushJobValidationError({
            provider: "apns",
            reason: "schema_invalid",
            detail: cause.message,
          }),
      ),
    );
    const mac = yield* Mac.Mac;
    const tag = Base64Url.decode(signed.signature);
    const valid =
      Result.isSuccess(tag) &&
      (yield* hmacKey(options.secret).pipe(
        Effect.flatMap((key) => mac.verify(key, tag.success, canonicalBytes(signed.payload))),
        Effect.orDie,
      ));
    if (!valid) {
      return yield* new PushJobValidationError({
        provider: "apns",
        reason: "invalid_signature",
        detail: "HMAC-SHA256 verification failed for APNs job",
        jobId: signed.payload.jobId,
      });
    }
    payload = signed.payload;
  } else {
    payload = yield* decodeApnsJob(raw).pipe(
      Effect.mapError(
        (cause) =>
          new PushJobValidationError({
            provider: "apns",
            reason: "schema_invalid",
            detail: cause.message,
          }),
      ),
    );
  }

  const shapeErr = validateApnsJobShape(payload);
  if (shapeErr !== null) return yield* shapeErr;
  const timeErr = validateTimeWindow(
    "apns",
    payload.jobId,
    payload.createdAt,
    payload.expiresAt,
    nowMs,
  );
  if (timeErr !== null) return yield* timeErr;
  return payload;
});

export const decodeAndValidateFcmJob = Effect.fn("iris.connect.push.decodeFcmJob")(function* (
  raw: unknown,
  options: {
    readonly secret?: Redacted.Redacted<string>;
    readonly nowMs?: number;
  } = {},
) {
  const nowMs = options.nowMs ?? (yield* Clock.currentTimeMillis);
  let payload: FcmDeliveryJob;

  if (options.secret !== undefined) {
    const signed = yield* decodeSignedFcmJob(raw).pipe(
      Effect.mapError(
        (cause) =>
          new PushJobValidationError({
            provider: "fcm",
            reason: "schema_invalid",
            detail: cause.message,
          }),
      ),
    );
    const mac = yield* Mac.Mac;
    const tag = Base64Url.decode(signed.signature);
    const valid =
      Result.isSuccess(tag) &&
      (yield* hmacKey(options.secret).pipe(
        Effect.flatMap((key) => mac.verify(key, tag.success, canonicalBytes(signed.payload))),
        Effect.orDie,
      ));
    if (!valid) {
      return yield* new PushJobValidationError({
        provider: "fcm",
        reason: "invalid_signature",
        detail: "HMAC-SHA256 verification failed for FCM job",
        jobId: signed.payload.jobId,
      });
    }
    payload = signed.payload;
  } else {
    payload = yield* decodeFcmJob(raw).pipe(
      Effect.mapError(
        (cause) =>
          new PushJobValidationError({
            provider: "fcm",
            reason: "schema_invalid",
            detail: cause.message,
          }),
      ),
    );
  }

  const timeErr = validateTimeWindow(
    "fcm",
    payload.jobId,
    payload.createdAt,
    payload.expiresAt,
    nowMs,
  );
  if (timeErr !== null) return yield* timeErr;
  return payload;
});

function settleDelivery<R, E extends PushDeliveryError>(
  message: QueueMessage<unknown>,
  effect: Effect.Effect<void, E, R>,
): Effect.Effect<"acked" | "retried", never, R> {
  return effect.pipe(
    Effect.matchEffect({
      onSuccess: () =>
        Effect.sync(() => {
          message.ack();
          return "acked" as const;
        }),
      onFailure: Effect.fnUntraced(function* (error: E) {
        if (error.retryable) {
          message.retry();
          yield* Effect.logWarning("Push queue delivery failed; retrying message", {
            messageId: message.id,
            provider: error.provider,
            reason: error.reason,
          });
          return "retried" as const;
        }
        message.ack();
        yield* Effect.logInfo("Push queue delivery permanently rejected; acknowledging", {
          messageId: message.id,
          provider: error.provider,
          reason: error.reason,
        });
        return "acked" as const;
      }),
    }),
  );
}

export const processApnsQueueMessage = Effect.fn("iris.connect.push.processApnsMessage")(function* <
  R,
>(
  message: QueueMessage<unknown>,
  deliver: (job: ApnsDeliveryJob) => Effect.Effect<void, PushDeliveryError, R>,
  options: { readonly secret?: Redacted.Redacted<string> } = {},
) {
  const validated = yield* decodeAndValidateApnsJob(message.body, options).pipe(Effect.result);
  if (Result.isFailure(validated)) {
    message.ack();
    yield* Effect.logWarning("Dropping invalid or expired APNs queue message", {
      messageId: message.id,
      reason: validated.failure.reason,
    });
    return "dropped" as const;
  }
  return yield* settleDelivery(message, deliver(validated.success));
});

export const processFcmQueueMessage = Effect.fn("iris.connect.push.processFcmMessage")(function* <
  R,
>(
  message: QueueMessage<unknown>,
  deliver: (job: FcmDeliveryJob) => Effect.Effect<void, PushDeliveryError, R>,
  options: { readonly secret?: Redacted.Redacted<string> } = {},
) {
  const validated = yield* decodeAndValidateFcmJob(message.body, options).pipe(Effect.result);
  if (Result.isFailure(validated)) {
    message.ack();
    yield* Effect.logWarning("Dropping invalid or expired FCM queue message", {
      messageId: message.id,
      reason: validated.failure.reason,
    });
    return "dropped" as const;
  }
  return yield* settleDelivery(message, deliver(validated.success));
});

export const consumeApnsBatch = Effect.fn("iris.connect.push.consumeApnsBatch")(function* <R>(
  messages: ReadonlyArray<QueueMessage<unknown>>,
  deliver: (job: ApnsDeliveryJob) => Effect.Effect<void, PushDeliveryError, R>,
  options: { readonly secret?: Redacted.Redacted<string> } = {},
): Effect.fn.Return<PushBatchResult, never, R | Mac.Mac> {
  let acked = 0;
  let retried = 0;
  let dropped = 0;
  for (const message of messages) {
    const outcome = yield* processApnsQueueMessage(message, deliver, options);
    if (outcome === "acked") acked += 1;
    else if (outcome === "retried") retried += 1;
    else dropped += 1;
  }
  return { acked, retried, dropped };
});

export const consumeFcmBatch = Effect.fn("iris.connect.push.consumeFcmBatch")(function* <R>(
  messages: ReadonlyArray<QueueMessage<unknown>>,
  deliver: (job: FcmDeliveryJob) => Effect.Effect<void, PushDeliveryError, R>,
  options: { readonly secret?: Redacted.Redacted<string> } = {},
): Effect.fn.Return<PushBatchResult, never, R | Mac.Mac> {
  let acked = 0;
  let retried = 0;
  let dropped = 0;
  for (const message of messages) {
    const outcome = yield* processFcmQueueMessage(message, deliver, options);
    if (outcome === "acked") acked += 1;
    else if (outcome === "retried") retried += 1;
    else dropped += 1;
  }
  return { acked, retried, dropped };
});

export const consumeApnsQueueStream = <R>(
  stream: Stream.Stream<QueueMessage<unknown>>,
  deliver: (job: ApnsDeliveryJob) => Effect.Effect<void, PushDeliveryError, R>,
  options: { readonly secret?: Redacted.Redacted<string> } = {},
) =>
  stream.pipe(Stream.runForEach((message) => processApnsQueueMessage(message, deliver, options)));

export const consumeFcmQueueStream = <R>(
  stream: Stream.Stream<QueueMessage<unknown>>,
  deliver: (job: FcmDeliveryJob) => Effect.Effect<void, PushDeliveryError, R>,
  options: { readonly secret?: Redacted.Redacted<string> } = {},
) => stream.pipe(Stream.runForEach((message) => processFcmQueueMessage(message, deliver, options)));
