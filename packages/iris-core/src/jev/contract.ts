import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const TYPE_NOUL = "noul" as const;
export const TYPE_CHOICE = "choice" as const;
export const TYPE_SCORE = "score" as const;

export type JevQuestionType = typeof TYPE_NOUL | typeof TYPE_CHOICE | typeof TYPE_SCORE;

export const MAX_QUESTIONS = 16;
export const MIN_CHOICE_OPTIONS = 2;
export const MAX_CHOICE_OPTIONS = 255;
export const MIN_SCORE_LEVELS = 2;
export const MAX_SCORE_LEVELS = 10;
export const MAX_REQUEST_BYTES = 48 * 1024;

export const QUESTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const textEncoder = new TextEncoder();

export class JevInvalidRequestError extends Schema.TaggedError<JevInvalidRequestError>()(
  "JevInvalidRequestError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `invalid decision request: ${this.detail}`;
  }
}

export interface JevQuestion {
  readonly type: string;
  readonly instructions: unknown;
  readonly criteria?: unknown;
}

export interface JevRequest {
  readonly state: unknown;
  readonly questions: Readonly<Record<string, JevQuestion>>;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStateValue(value: unknown): boolean {
  return typeof value === "string" || isPlainObject(value) || Array.isArray(value);
}

function isNonEmptyValue(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim() !== "";
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (isPlainObject(value)) {
    return Object.keys(value).length > 0;
  }
  return false;
}

function isStringOrNull(value: unknown): boolean {
  return typeof value === "string" || value === null;
}

function quoteJson(value: string): string {
  return JSON.stringify(value);
}

function parseJsonStrict(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function validateNoulCriteria(criteria: unknown): string | undefined {
  if (criteria === undefined || criteria === null) {
    return undefined;
  }
  if (!isPlainObject(criteria)) {
    return "criteria: a noul's criteria must be an object";
  }
  for (const [key, desc] of Object.entries(criteria)) {
    if (key !== "true" && key !== "false") {
      return `criteria: a noul's criteria name only true and false, got ${quoteJson(key)}`;
    }
    if (!isStringOrNull(desc)) {
      return `criteria.${key}: a description must be a string or null`;
    }
  }
  return undefined;
}

function validateChoiceCriteria(criteria: unknown): string | undefined {
  if (!isPlainObject(criteria)) {
    return `criteria: a choice needs an object of ${MIN_CHOICE_OPTIONS} to ${MAX_CHOICE_OPTIONS} options`;
  }
  const entries = Object.entries(criteria);
  if (entries.length < MIN_CHOICE_OPTIONS || entries.length > MAX_CHOICE_OPTIONS) {
    return `criteria: a choice needs ${MIN_CHOICE_OPTIONS} to ${MAX_CHOICE_OPTIONS} options, got ${entries.length}`;
  }
  for (const [option, desc] of entries) {
    if (option === "") {
      return "criteria: a choice may not offer an empty option";
    }
    if (!isStringOrNull(desc)) {
      return `criteria.${option}: a description must be a string or null`;
    }
  }
  return undefined;
}

function validateScoreCriteria(criteria: unknown): string | undefined {
  if (!Array.isArray(criteria)) {
    return `criteria: a score needs an array of ${MIN_SCORE_LEVELS} to ${MAX_SCORE_LEVELS} levels`;
  }
  if (criteria.length < MIN_SCORE_LEVELS || criteria.length > MAX_SCORE_LEVELS) {
    return `criteria: a score needs ${MIN_SCORE_LEVELS} to ${MAX_SCORE_LEVELS} levels, got ${criteria.length}`;
  }
  for (let i = 0; i < criteria.length; i++) {
    const level: unknown = criteria[i];
    if (typeof level !== "string" || level.trim() === "") {
      return `criteria[${i}]: a level must be a non-blank string`;
    }
  }
  return undefined;
}

function validateQuestion(q: JevQuestion): string | undefined {
  if (!isNonEmptyValue(q.instructions)) {
    return "instructions: must be a non-empty string, object or array";
  }
  switch (q.type) {
    case TYPE_NOUL:
      return validateNoulCriteria(q.criteria);
    case TYPE_CHOICE:
      return validateChoiceCriteria(q.criteria);
    case TYPE_SCORE:
      return validateScoreCriteria(q.criteria);
    default:
      return `type: must be ${quoteJson(TYPE_NOUL)}, ${quoteJson(TYPE_CHOICE)} or ${quoteJson(TYPE_SCORE)}, got ${quoteJson(q.type)}`;
  }
}

export function validateRequestSync(req: JevRequest): JevInvalidRequestError | undefined {
  if (!isStateValue(req.state)) {
    return new JevInvalidRequestError({
      detail: "state must be a string, object or array",
    });
  }
  const ids = Object.keys(req.questions);
  if (ids.length < 1 || ids.length > MAX_QUESTIONS) {
    return new JevInvalidRequestError({
      detail: `a request asks 1 to ${MAX_QUESTIONS} questions, got ${ids.length}`,
    });
  }
  for (const id of ids.sort()) {
    if (!QUESTION_ID_RE.test(id)) {
      return new JevInvalidRequestError({
        detail: `question id ${quoteJson(id)} must match ${QUESTION_ID_RE.source}`,
      });
    }
    const q = req.questions[id];
    if (!q) {
      continue;
    }
    const err = validateQuestion(q);
    if (err !== undefined) {
      return new JevInvalidRequestError({
        detail: `questions.${id}.${err}`,
      });
    }
  }
  return undefined;
}

export const validateRequest = Effect.fn("iris.jev.validateRequest")(function* (req: JevRequest) {
  const err = validateRequestSync(req);
  if (err) {
    return yield* err;
  }
  return req;
});

function parseQuestionObject(
  value: unknown,
):
  | { readonly ok: true; readonly question: JevQuestion }
  | { readonly ok: false; readonly detail: string } {
  if (!isPlainObject(value)) {
    return { ok: false, detail: "question must be a JSON object" };
  }
  for (const key of Object.keys(value)) {
    if (key !== "type" && key !== "instructions" && key !== "criteria") {
      return { ok: false, detail: `json: unknown field ${quoteJson(key)}` };
    }
  }
  const rawType = value["type"];
  if (rawType !== undefined && rawType !== null && typeof rawType !== "string") {
    return { ok: false, detail: "json: cannot unmarshal non-string into Question.type" };
  }
  const type = typeof rawType === "string" ? rawType : "";
  const instructions = value["instructions"];
  const hasCriteria = Object.prototype.hasOwnProperty.call(value, "criteria");
  const question: JevQuestion = hasCriteria
    ? { type, instructions, criteria: value["criteria"] }
    : { type, instructions };
  return { ok: true, question };
}

export const decodeRequest = Effect.fn("iris.jev.decodeRequest")(function* (raw: string) {
  const byteLen = textEncoder.encode(raw).byteLength;
  if (byteLen > MAX_REQUEST_BYTES) {
    return yield* new JevInvalidRequestError({
      detail: `request is ${byteLen} bytes; the limit is ${MAX_REQUEST_BYTES}, to fit Jev's context`,
    });
  }
  const parsed = parseJsonStrict(raw);
  if (!parsed.ok) {
    return yield* new JevInvalidRequestError({ detail: parsed.error });
  }
  if (!isPlainObject(parsed.value)) {
    return yield* new JevInvalidRequestError({ detail: "request must be a JSON object" });
  }
  for (const key of Object.keys(parsed.value)) {
    if (key !== "state" && key !== "questions") {
      return yield* new JevInvalidRequestError({
        detail: `json: unknown field ${quoteJson(key)}`,
      });
    }
  }
  const rawQuestions = parsed.value["questions"];
  const questions: Record<string, JevQuestion> = {};
  if (rawQuestions !== undefined && rawQuestions !== null) {
    if (!isPlainObject(rawQuestions)) {
      return yield* new JevInvalidRequestError({
        detail: "json: cannot unmarshal non-object into Request.questions",
      });
    }
    for (const [id, rawQ] of Object.entries(rawQuestions)) {
      const decodedQ = parseQuestionObject(rawQ);
      if (!decodedQ.ok) {
        return yield* new JevInvalidRequestError({ detail: decodedQ.detail });
      }
      questions[id] = decodedQ.question;
    }
  }
  const req: JevRequest = {
    state: parsed.value["state"],
    questions,
  };
  return yield* validateRequest(req);
});

export function questionOptions(q: JevQuestion): ReadonlySet<string> | undefined {
  if (q.type !== TYPE_CHOICE || !isPlainObject(q.criteria)) {
    return undefined;
  }
  return new Set(Object.keys(q.criteria));
}

export function questionLevels(q: JevQuestion): number {
  if (q.type !== TYPE_SCORE || !Array.isArray(q.criteria)) {
    return 0;
  }
  return q.criteria.length;
}
