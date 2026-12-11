import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  isPlainObject,
  type JevQuestion,
  type JevQuestionType,
  type JevRequest,
  questionLevels,
  questionOptions,
  TYPE_CHOICE,
  TYPE_NOUL,
  TYPE_SCORE,
} from "./contract.ts";

export const COST_REPORTED = "reported" as const;
export const COST_ESTIMATED = "estimated" as const;
export const COST_UNKNOWN = "unknown" as const;

export type JevCostSource = typeof COST_REPORTED | typeof COST_ESTIMATED | typeof COST_UNKNOWN;

export const MAX_ERROR_MESSAGE = 200;

const textEncoder = new TextEncoder();

export class JevInvalidAnswerError extends Schema.TaggedError<JevInvalidAnswerError>()(
  "JevInvalidAnswerError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `invalid Jev answer: ${this.detail}`;
  }
}

export interface JevAnswer {
  readonly type: JevQuestionType;
  readonly noul?: number | undefined;
  readonly choice?: string | undefined;
  readonly score?: number | undefined;
  readonly legend?: Readonly<Record<string, string>> | undefined;
  readonly probabilities?: Readonly<Record<string, number>> | undefined;
  readonly confidence?: number | undefined;
}

export interface JevResponse {
  readonly model: string;
  readonly answers: Readonly<Record<string, JevAnswer>>;
  readonly costUsd?: number | undefined;
  readonly costSource: JevCostSource;
  readonly latencyMs: number;
}

export interface JevUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd?: number | undefined;
}

export interface JevReply {
  readonly model: string;
  readonly answers: unknown;
  readonly usage: JevUsage;
}

function quoteJson(value: string): string {
  return JSON.stringify(value);
}

function encodeJson(value: unknown): string {
  return JSON.stringify(value);
}

function parseJson(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

export function buildUpstreamBody(model: string, req: JevRequest): string {
  const sortedQuestions: Record<string, unknown> = {};
  for (const id of Object.keys(req.questions).sort()) {
    const q = req.questions[id];
    if (!q) {
      continue;
    }
    const uq: Record<string, unknown> = {
      type: q.type,
      instructions: q.instructions,
    };
    if (q.criteria !== undefined && q.criteria !== null) {
      uq["criteria"] = q.criteria;
    }
    sortedQuestions[id] = uq;
  }
  return encodeJson({
    model,
    state: req.state,
    questions: sortedQuestions,
  });
}

export function buildUpstreamHeaders(apiKey: string): Readonly<Record<string, string>> {
  return {
    "content-type": "application/json",
    accept: "application/json",
    "accept-encoding": "identity",
    authorization: `Bearer ${apiKey}`,
  };
}

export const parseReply = Effect.fn("iris.jev.parseReply")(function* (raw: string) {
  const parsed = parseJson(raw);
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    return yield* new JevInvalidAnswerError({
      detail: "the reply is not a decisions reply",
    });
  }
  const env = parsed.value;
  const model = typeof env["model"] === "string" ? env["model"] : "";
  const answers = env["answers"];

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd: number | undefined;

  const rawUsage = env["usage"];
  if (isPlainObject(rawUsage)) {
    const rawIn = rawUsage["input_tokens"];
    if (typeof rawIn === "number" && Number.isInteger(rawIn)) {
      inputTokens = Math.max(rawIn, 0);
    }
    const rawOut = rawUsage["output_tokens"];
    if (typeof rawOut === "number" && Number.isInteger(rawOut)) {
      outputTokens = Math.max(rawOut, 0);
    }
    const rawCost = rawUsage["cost"];
    if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0) {
      costUsd = rawCost;
    }
  }

  const usage: JevUsage =
    costUsd !== undefined ? { inputTokens, outputTokens, costUsd } : { inputTokens, outputTokens };

  return {
    model,
    answers,
    usage,
  } satisfies JevReply;
});

function isUnit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseProbabilities(
  raw: unknown,
  validKey: (key: string) => boolean,
):
  | { readonly ok: true; readonly probabilities: Record<string, number> }
  | { readonly ok: false; readonly error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "probabilities are missing" };
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    return { ok: false, error: "probabilities are missing" };
  }
  const probabilities: Record<string, number> = {};
  for (const [k, v] of entries) {
    if (!validKey(k)) {
      return { ok: false, error: `probabilities name ${quoteJson(k)}, which was not offered` };
    }
    if (!isUnit(v)) {
      return { ok: false, error: `probabilities[${quoteJson(k)}] must be from 0 to 1` };
    }
    probabilities[k] = v;
  }
  return { ok: true, probabilities };
}

function checkAnswer(
  q: JevQuestion,
  raw: Record<string, unknown>,
):
  | { readonly ok: true; readonly answer: JevAnswer }
  | { readonly ok: false; readonly error: string } {
  const rawType = raw["type"];
  if (rawType !== undefined && rawType !== null && typeof rawType !== "string") {
    return { ok: false, error: "not an answer object" };
  }
  const aType = typeof rawType === "string" ? rawType : "";
  if (aType !== q.type) {
    return { ok: false, error: `type ${quoteJson(aType)}, want ${quoteJson(q.type)}` };
  }

  if (q.type === TYPE_NOUL) {
    const rawNoul = raw["noul"];
    if (!isUnit(rawNoul)) {
      return { ok: false, error: "noul must be a probability from 0 to 1" };
    }
    return { ok: true, answer: { type: TYPE_NOUL, noul: rawNoul } };
  }

  if (q.type === TYPE_CHOICE) {
    const options = questionOptions(q);
    const rawChoice = raw["choice"];
    const choice = typeof rawChoice === "string" ? rawChoice : "";
    if (!options || !options.has(choice)) {
      return { ok: false, error: `choice ${quoteJson(choice)} is not an offered option` };
    }
    const probRes = parseProbabilities(raw["probabilities"], (k) => options.has(k));
    if (!probRes.ok) {
      return { ok: false, error: probRes.error };
    }
    const rawConfidence = raw["confidence"];
    if (!isUnit(rawConfidence)) {
      return { ok: false, error: "confidence must be from 0 to 1" };
    }
    return {
      ok: true,
      answer: {
        type: TYPE_CHOICE,
        choice,
        probabilities: probRes.probabilities,
        confidence: rawConfidence,
      },
    };
  }

  const levels = questionLevels(q);
  const rawScore = raw["score"];
  if (
    typeof rawScore !== "number" ||
    !Number.isFinite(rawScore) ||
    rawScore < 0 ||
    rawScore > levels - 1
  ) {
    return { ok: false, error: `score must be from 0 to ${levels - 1}` };
  }

  const isLevel = (k: string): boolean => {
    if (!/^\d+$/.test(k)) {
      return false;
    }
    const n = Number(k);
    return Number.isInteger(n) && n >= 0 && n < levels && String(n) === k;
  };

  let legend: Record<string, string> | undefined;
  const rawLegend = raw["legend"];
  if (rawLegend !== undefined && rawLegend !== null) {
    if (!isPlainObject(rawLegend)) {
      return { ok: false, error: "not an answer object" };
    }
    legend = {};
    for (const [k, v] of Object.entries(rawLegend)) {
      if (!isLevel(k)) {
        return { ok: false, error: `legend names level ${quoteJson(k)}, want 0 to ${levels - 1}` };
      }
      if (typeof v !== "string") {
        return { ok: false, error: "not an answer object" };
      }
      legend[k] = v;
    }
    if (Object.keys(legend).length === 0) {
      legend = undefined;
    }
  }

  const probRes = parseProbabilities(raw["probabilities"], isLevel);
  if (!probRes.ok) {
    return { ok: false, error: probRes.error };
  }
  const rawConfidence = raw["confidence"];
  if (!isUnit(rawConfidence)) {
    return { ok: false, error: "confidence must be from 0 to 1" };
  }
  return {
    ok: true,
    answer:
      legend !== undefined
        ? {
            type: TYPE_SCORE,
            score: rawScore,
            legend,
            probabilities: probRes.probabilities,
            confidence: rawConfidence,
          }
        : {
            type: TYPE_SCORE,
            score: rawScore,
            probabilities: probRes.probabilities,
            confidence: rawConfidence,
          },
  };
}

export const parseAnswers = Effect.fn("iris.jev.parseAnswers")(function* (
  reply: JevReply,
  req: JevRequest,
) {
  let answersMap: Record<string, unknown> = {};
  if (reply.answers !== undefined && reply.answers !== null) {
    if (!isPlainObject(reply.answers)) {
      return yield* new JevInvalidAnswerError({
        detail: "answers is not an object of answers",
      });
    }
    answersMap = reply.answers;
  }

  const out: Record<string, JevAnswer> = {};
  for (const id of Object.keys(req.questions).sort()) {
    if (!Object.prototype.hasOwnProperty.call(answersMap, id)) {
      return yield* new JevInvalidAnswerError({
        detail: `answers.${id}: missing`,
      });
    }
    const raw = answersMap[id];
    if (!isPlainObject(raw)) {
      return yield* new JevInvalidAnswerError({
        detail: `answers.${id}: not an answer object`,
      });
    }
    const q = req.questions[id];
    if (!q) {
      continue;
    }
    const checked = checkAnswer(q, raw);
    if (!checked.ok) {
      return yield* new JevInvalidAnswerError({
        detail: `answers.${id}: ${checked.error}`,
      });
    }
    out[id] = checked.answer;
  }

  for (const id of Object.keys(answersMap).sort()) {
    if (!Object.prototype.hasOwnProperty.call(req.questions, id)) {
      return yield* new JevInvalidAnswerError({
        detail: `answers.${id}: no such question was asked`,
      });
    }
  }

  return out;
});

function truncateUtf8(s: string, maxBytes: number): string {
  if (textEncoder.encode(s).byteLength <= maxBytes) {
    return s;
  }
  let used = 0;
  let cut = 0;
  for (const ch of s) {
    const chBytes = textEncoder.encode(ch).byteLength;
    if (used + chBytes > maxBytes) {
      break;
    }
    used += chBytes;
    cut += ch.length;
  }
  return `${s.slice(0, cut)}...`;
}

export function errorMessage(raw: string): string {
  let msg = "";
  const parsed = parseJson(raw);
  if (parsed.ok && isPlainObject(parsed.value)) {
    const body = parsed.value;
    const rawErr = body["error"];
    if (
      isPlainObject(rawErr) &&
      typeof rawErr["message"] === "string" &&
      rawErr["message"] !== ""
    ) {
      msg = rawErr["message"];
    } else if (typeof rawErr === "string" && rawErr !== "") {
      msg = rawErr;
    } else if (typeof body["message"] === "string" && body["message"] !== "") {
      msg = body["message"];
    } else if (typeof body["detail"] === "string" && body["detail"] !== "") {
      msg = body["detail"];
    }
  }
  if (msg === "") {
    msg = raw;
  }
  const collapsed = msg.trim().split(/\s+/).filter(Boolean).join(" ");
  return truncateUtf8(collapsed, MAX_ERROR_MESSAGE);
}
