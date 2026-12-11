import type { ResetCredits, UsageWindow } from "@lathe/iris-contract/status";
import { EgressTransport } from "@lathe/iris-core/egress/transport";
import { modelFamily } from "@lathe/iris-core/quota";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const ANTHROPIC_USAGE_ENDPOINT =
  "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const ANTHROPIC_BETA_HEADER = "oauth-2025-04-20";
const CLAUDE_CODE_USER_AGENT = "claude-code/2.1.0";
const CLAUDE_RESET_PROGRAM = "cedar_ember";
const CODEX_BASE_URL = "https://chatgpt.com";
const CODEX_USAGE_PATH = "/backend-api/wham/usage";
const CODEX_RESET_CREDITS_PATH = "/backend-api/wham/rate-limit-reset-credits";

export const ProbeErrorReason = Schema.Literals([
  "http_error",
  "invalid_response",
  "transport_error",
]);
export type ProbeErrorReason = typeof ProbeErrorReason.Type;

export class ProbeError extends Schema.TaggedError<ProbeError>()("ProbeError", {
  provider: Schema.String,
  reason: ProbeErrorReason,
  status: Schema.optional(Schema.Int),
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.provider} ${this.reason}: ${this.detail}`;
  }
}

export type RedeemOutcome =
  | "reset"
  | "nothingToReset"
  | "noCredit"
  | "alreadyRedeemed"
  | "coolingDown"
  | "rateLimited"
  | "signedOut"
  | "unconfirmed";

export interface ProbedQuotaState {
  readonly util5h?: number | undefined;
  readonly has5h: boolean;
  readonly reset5h?: number | undefined;
  readonly util7d?: number | undefined;
  readonly has7d: boolean;
  readonly reset7d?: number | undefined;
  readonly perModel?: Readonly<Record<string, UsageWindow>> | undefined;
  readonly observedAt: number;
}

export interface AnthropicUsageReading {
  readonly quota: ProbedQuotaState;
  readonly resetCredits?: ResetCredits | undefined;
  readonly nextWeeklyGrantId?: string | undefined;
  readonly nextFableGrantId?: string | undefined;
}

const AnthropicWindowSchema = Schema.Struct({
  utilization: Schema.optional(Schema.NullOr(Schema.Number)),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const AnthropicLimitSchema = Schema.Struct({
  kind: Schema.optional(Schema.String),
  percent: Schema.optional(Schema.Number),
  resets_at: Schema.optional(Schema.NullOr(Schema.String)),
  scope: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        model: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              display_name: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  ),
});

const CedarGrantSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  resets_left: Schema.optional(Schema.Number),
  ends_at: Schema.optional(Schema.NullOr(Schema.String)),
  paused: Schema.optional(Schema.Boolean),
  usable_now: Schema.optional(Schema.Boolean),
  clears: Schema.optional(Schema.Array(Schema.String)),
});

const CedarEmberSchema = Schema.Struct({
  eligible: Schema.optional(Schema.Boolean),
  grants: Schema.optional(Schema.Array(CedarGrantSchema)),
  next_grant_id: Schema.optional(Schema.NullOr(Schema.String)),
});

const AnthropicUsageResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    five_hour: Schema.optional(Schema.NullOr(AnthropicWindowSchema)),
    seven_day: Schema.optional(Schema.NullOr(AnthropicWindowSchema)),
    limits: Schema.optional(Schema.NullOr(Schema.Array(AnthropicLimitSchema))),
    cedar_ember: Schema.optional(Schema.NullOr(CedarEmberSchema)),
  }),
);
const decodeAnthropicUsage = Schema.decodeUnknownOption(AnthropicUsageResponseSchema);

const AnthropicRedeemResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(Schema.String),
  }),
);
const decodeAnthropicRedeem = Schema.decodeUnknownOption(AnthropicRedeemResponseSchema);

const CodexUsageResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    rate_limit_reset_credits: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          available_count: Schema.optional(Schema.Number),
          applicable_available_count: Schema.optional(Schema.Number),
        }),
      ),
    ),
  }),
);
const decodeCodexUsage = Schema.decodeUnknownOption(CodexUsageResponseSchema);

const CodexCreditsListSchema = Schema.fromJsonString(
  Schema.Struct({
    credits: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.optional(Schema.String),
          status: Schema.optional(Schema.String),
          is_supported_by_plan: Schema.optional(Schema.Boolean),
          expires_at: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);
const decodeCodexCreditsList = Schema.decodeUnknownOption(CodexCreditsListSchema);

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

function parseRfc3339Ms(raw: string | null | undefined): number | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const parsed = DateTime.make(raw.trim());
  if (Option.isNone(parsed)) return undefined;
  const ms = DateTime.toEpochMillis(parsed.value);
  return ms > 0 ? ms : undefined;
}

interface ParsedGrant {
  readonly id: string;
  readonly expiresAt: number | undefined;
}

function pickNextGrant(
  current: ParsedGrant | undefined,
  candidate: ParsedGrant,
  named: string,
): ParsedGrant {
  if (!current) return candidate;
  if (current.id === named) return current;
  if (candidate.id === named) return candidate;
  if (candidate.expiresAt === undefined) return current;
  if (current.expiresAt === undefined || candidate.expiresAt < current.expiresAt) return candidate;
  return current;
}

export function parseAnthropicUsageBody(
  rawBody: string,
  nowMs: number,
): Option.Option<AnthropicUsageReading> {
  const parsedOpt = decodeAnthropicUsage(rawBody);
  if (Option.isNone(parsedOpt)) return Option.none();
  const parsed = parsedOpt.value;

  const has5h =
    parsed.five_hour?.utilization !== undefined && parsed.five_hour?.utilization !== null;
  const util5h = has5h ? (parsed.five_hour?.utilization ?? 0) / 100 : undefined;
  const reset5h = parseRfc3339Ms(parsed.five_hour?.resets_at);

  const has7d =
    parsed.seven_day?.utilization !== undefined && parsed.seven_day?.utilization !== null;
  const util7d = has7d ? (parsed.seven_day?.utilization ?? 0) / 100 : undefined;
  const reset7d = parseRfc3339Ms(parsed.seven_day?.resets_at);

  const perModel: Record<string, UsageWindow> = {};
  for (const limit of parsed.limits ?? []) {
    if (limit.kind !== "weekly_scoped" || !limit.scope?.model?.display_name) continue;
    const fam = modelFamily(limit.scope.model.display_name);
    if (!fam) continue;
    const resetsAt = parseRfc3339Ms(limit.resets_at);
    perModel[fam] = {
      key: fam,
      utilization: (limit.percent ?? 0) / 100,
      hasData: true,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    };
  }

  const quota: ProbedQuotaState = {
    ...(util5h !== undefined ? { util5h } : {}),
    has5h,
    ...(reset5h !== undefined ? { reset5h } : {}),
    ...(util7d !== undefined ? { util7d } : {}),
    has7d,
    ...(reset7d !== undefined ? { reset7d } : {}),
    ...(Object.keys(perModel).length > 0 ? { perModel } : {}),
    observedAt: nowMs,
  };

  let resetCredits: ResetCredits | undefined;
  let nextWeeklyGrant: ParsedGrant | undefined;
  let nextFableGrant: ParsedGrant | undefined;

  const cedar = parsed.cedar_ember;
  if (cedar && cedar.eligible) {
    const named = cedar.next_grant_id ?? "";
    let weekly = 0;
    let fable = 0;
    for (const grant of cedar.grants ?? []) {
      const id = grant.id ?? "";
      const left = Math.trunc(grant.resets_left ?? 0);
      if (id === "" || grant.paused || !grant.usable_now || left <= 0) continue;
      let expiresAt: number | undefined;
      if (grant.ends_at !== undefined && grant.ends_at !== null && grant.ends_at !== "") {
        expiresAt = parseRfc3339Ms(grant.ends_at);
        if (expiresAt === undefined || expiresAt <= nowMs) continue;
      }
      const clears = grant.clears ?? [];
      const candidate: ParsedGrant = { id, expiresAt };
      if (clears.includes("seven_day")) {
        weekly += left;
        nextWeeklyGrant = pickNextGrant(nextWeeklyGrant, candidate, named);
      } else if (clears.includes("seven_day_overage_included")) {
        fable += left;
        nextFableGrant = pickNextGrant(nextFableGrant, candidate, named);
      }
    }
    resetCredits = {
      weekly,
      usableNow: weekly,
      fable,
      ...(nextWeeklyGrant?.expiresAt !== undefined
        ? { nextWeekly: { amount: 1, at: nextWeeklyGrant.expiresAt } }
        : {}),
      ...(nextFableGrant?.expiresAt !== undefined
        ? { nextFable: { amount: 1, at: nextFableGrant.expiresAt } }
        : {}),
      checkedAt: nowMs,
    };
  }

  return Option.some({
    quota,
    ...(resetCredits !== undefined ? { resetCredits } : {}),
    ...(nextWeeklyGrant?.id ? { nextWeeklyGrantId: nextWeeklyGrant.id } : {}),
    ...(nextFableGrant?.id ? { nextFableGrantId: nextFableGrant.id } : {}),
  });
}

export const probeAnthropicUsage = Effect.fn("iris.probe.anthropicUsage")(function* (
  accessToken: string,
  endpoint: string = ANTHROPIC_USAGE_ENDPOINT,
) {
  const transport = yield* EgressTransport;
  const req = new Request(endpoint, {
    method: "GET",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "anthropic-beta": ANTHROPIC_BETA_HEADER,
      "user-agent": CLAUDE_CODE_USER_AGENT,
      accept: "application/json",
    },
  });
  const response = yield* transport.fetch("anthropic", req).pipe(
    Effect.mapError(
      (error) =>
        new ProbeError({
          provider: "anthropic",
          reason: "transport_error",
          detail: error.message,
        }),
    ),
  );
  const body = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: () =>
      new ProbeError({
        provider: "anthropic",
        reason: "transport_error",
        detail: "Failed to read Anthropic usage body",
      }),
  });
  if (response.status !== 200) {
    return yield* new ProbeError({
      provider: "anthropic",
      reason: "http_error",
      status: response.status,
      detail: body.slice(0, 200),
    });
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const reading = parseAnthropicUsageBody(body, nowMs);
  if (Option.isNone(reading)) {
    return yield* new ProbeError({
      provider: "anthropic",
      reason: "invalid_response",
      detail: "Failed to parse Anthropic usage response JSON",
    });
  }
  return reading.value;
});

export const probeCodexResetCredits = Effect.fn("iris.probe.codexResetCredits")(function* (
  accessToken: string,
  accountExtId?: string,
  baseUrl: string = CODEX_BASE_URL,
) {
  const transport = yield* EgressTransport;
  const headers = new Headers({
    authorization: `Bearer ${accessToken}`,
    accept: "application/json",
    originator: "codex_cli_rs",
  });
  if (accountExtId) {
    headers.set("chatgpt-account-id", accountExtId);
  }
  const req = new Request(`${baseUrl.replace(/\/+$/u, "")}${CODEX_USAGE_PATH}`, {
    method: "GET",
    headers,
  });
  const response = yield* transport.fetch("openai_codex", req).pipe(
    Effect.mapError(
      (error) =>
        new ProbeError({
          provider: "openai_codex",
          reason: "transport_error",
          detail: error.message,
        }),
    ),
  );
  const body = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: () =>
      new ProbeError({
        provider: "openai_codex",
        reason: "transport_error",
        detail: "Failed to read Codex usage body",
      }),
  });
  if (response.status !== 200) {
    return yield* new ProbeError({
      provider: "openai_codex",
      reason: "http_error",
      status: response.status,
      detail: body.slice(0, 200),
    });
  }
  const parsed = decodeCodexUsage(body);
  if (Option.isNone(parsed)) {
    return yield* new ProbeError({
      provider: "openai_codex",
      reason: "invalid_response",
      detail: "Failed to parse Codex usage response JSON",
    });
  }
  const credits = parsed.value.rate_limit_reset_credits;
  if (!credits) return undefined;
  const nowMs = yield* Clock.currentTimeMillis;
  const weekly = Math.max(0, Math.trunc(credits.available_count ?? 0));
  const usableNow = Math.min(
    weekly,
    Math.max(0, Math.trunc(credits.applicable_available_count ?? 0)),
  );
  return {
    weekly,
    usableNow,
    fable: 0,
    checkedAt: nowMs,
  } satisfies ResetCredits;
});

const CLAUDE_REDEEM_OUTCOME: Readonly<Record<string, RedeemOutcome>> = {
  reset: "reset",
  already_used: "alreadyRedeemed",
  not_limited: "nothingToReset",
  ineligible: "noCredit",
  cooldown: "coolingDown",
};

export const redeemAnthropicResetCreditUpstream = Effect.fn("iris.probe.redeemAnthropicReset")(
  function* (params: {
    readonly accessToken: string;
    readonly orgUuid: string;
    readonly grantId: string;
    readonly requestId: string;
    readonly baseUrl?: string | undefined;
  }) {
    const transport = yield* EgressTransport;
    const base = (params.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/u, "");
    const req = new Request(
      `${base}/api/organizations/${encodeURIComponent(params.orgUuid)}/reset_rate_limits`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${params.accessToken}`,
          "anthropic-beta": ANTHROPIC_BETA_HEADER,
          "user-agent": CLAUDE_CODE_USER_AGENT,
          "content-type": "application/json",
        },
        body: encodeJsonRecord({
          program: CLAUDE_RESET_PROGRAM,
          grant_id: params.grantId,
          request_id: params.requestId,
        }),
      },
    );
    const responseRes = yield* transport.fetch("anthropic", req).pipe(Effect.result);
    if (responseRes._tag === "Failure") {
      return "unconfirmed" as RedeemOutcome;
    }
    const response = responseRes.success;
    if (response.status === 429) return "rateLimited" as RedeemOutcome;
    if (response.status === 401 || response.status === 403) return "signedOut" as RedeemOutcome;
    if (response.status >= 500) return "unconfirmed" as RedeemOutcome;
    if (response.status < 200 || response.status >= 300) {
      return "unconfirmed" as RedeemOutcome;
    }
    const raw = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => "",
    }).pipe(Effect.orElseSucceed(() => ""));
    const parsed = decodeAnthropicRedeem(raw);
    if (Option.isNone(parsed) || !parsed.value.result) return "unconfirmed" as RedeemOutcome;
    return CLAUDE_REDEEM_OUTCOME[parsed.value.result] ?? ("unconfirmed" as RedeemOutcome);
  },
);

export const redeemCodexResetCreditUpstream = Effect.fn("iris.probe.redeemCodexReset")(
  function* (params: {
    readonly accessToken: string;
    readonly accountExtId?: string | undefined;
    readonly baseUrl?: string | undefined;
  }) {
    const transport = yield* EgressTransport;
    const base = (params.baseUrl ?? CODEX_BASE_URL).replace(/\/+$/u, "");
    const makeHeaders = (withJson: boolean) => {
      const h = new Headers({
        authorization: `Bearer ${params.accessToken}`,
        accept: "application/json",
        originator: "codex_cli_rs",
      });
      if (params.accountExtId) h.set("chatgpt-account-id", params.accountExtId);
      if (withJson) h.set("content-type", "application/json");
      return h;
    };

    const listReq = new Request(`${base}${CODEX_RESET_CREDITS_PATH}`, {
      method: "GET",
      headers: makeHeaders(false),
    });
    const listRes = yield* transport.fetch("openai_codex", listReq).pipe(Effect.result);
    if (listRes._tag === "Failure") return "unconfirmed" as RedeemOutcome;
    if (listRes.success.status === 401 || listRes.success.status === 403) {
      return "signedOut" as RedeemOutcome;
    }
    if (listRes.success.status !== 200) return "unconfirmed" as RedeemOutcome;

    const listBody = yield* Effect.tryPromise({
      try: () => listRes.success.text(),
      catch: () => "",
    }).pipe(Effect.orElseSucceed(() => ""));
    const parsedList = decodeCodexCreditsList(listBody);
    if (Option.isNone(parsedList)) return "unconfirmed" as RedeemOutcome;

    const nowMs = yield* Clock.currentTimeMillis;
    const available = (parsedList.value.credits ?? [])
      .filter((c) => c.id && c.status === "available" && c.is_supported_by_plan !== false)
      .map((c) => ({ id: c.id!, expiresAt: parseRfc3339Ms(c.expires_at) }))
      .filter((c) => c.expiresAt === undefined || c.expiresAt > nowMs)
      .sort(
        (a, b) =>
          (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER),
      );

    const chosen = available[0];
    if (!chosen) return "noCredit" as RedeemOutcome;

    const consumeReq = new Request(`${base}${CODEX_RESET_CREDITS_PATH}/consume`, {
      method: "POST",
      headers: makeHeaders(true),
      body: encodeJsonRecord({ credit_id: chosen.id }),
    });
    const consumeRes = yield* transport.fetch("openai_codex", consumeReq).pipe(Effect.result);
    if (consumeRes._tag === "Failure") return "unconfirmed" as RedeemOutcome;
    if (consumeRes.success.status === 429) return "rateLimited" as RedeemOutcome;
    if (consumeRes.success.status === 401 || consumeRes.success.status === 403) {
      return "signedOut" as RedeemOutcome;
    }
    if (consumeRes.success.status >= 200 && consumeRes.success.status < 300) {
      return "reset" as RedeemOutcome;
    }
    return "unconfirmed" as RedeemOutcome;
  },
);
