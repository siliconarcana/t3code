/**
 * Fork-only: logging an Iris gateway's pooled account in again. The gateway runs the OAuth flow and
 * keeps every token; this module caches its session view per account and polls device logins.
 *
 * @module usage/irisAccountLogin
 */
import {
  UsageLimitSourceError,
  type UsageLimitSourceAccountLogin,
  type UsageLimitSourceAccountLoginInput,
  type UsageLimitSourceAccountLoginResult,
  type UsageLimitSourceAccountLoginState,
  type UsageLimitSourceId,
} from "@lathe/contracts";
import { ReloginSessionView } from "@lathe/iris-contract/relogin";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { IrisReadError, makeIrisApi } from "./irisApi.ts";

/** How often a device login is re-read while the user approves it. */
const POLL_EVERY = Duration.seconds(3);
/** A finished login stays on the snapshot this long, so a client sees how it ended. */
const KEEP_FINISHED_MS = 60_000;
const CALL = { timeout: "90 seconds", unanswered: "The gateway did not answer." } as const;

const terminal = (state: UsageLimitSourceAccountLoginState) =>
  state === "completed" || state === "failed" || state === "expired";

/** The gateway wraps a session view as `{ ok, session }`; an older build sent the view bare. */
const SessionReply = Schema.Union([
  Schema.Struct({ session: ReloginSessionView }),
  ReloginSessionView,
]);
const decodeSessionReply = Schema.decodeUnknownEffect(SessionReply);

const nonEmpty = (value: string | undefined) => (value && value.trim() !== "" ? value : undefined);

function loginState(view: ReloginSessionView): UsageLimitSourceAccountLoginState {
  switch (view.status) {
    case "pending":
    case "awaiting_user":
      return view.method === "device" ? "awaiting_approval" : "awaiting_code";
    case "verifying":
      return "exchanging";
    case "succeeded":
      return "completed";
    case "expired":
      return "expired";
    case "failed":
    case "cancelled":
      return "failed";
  }
}

/** The gateway's view in contract form. */
function toLogin(view: ReloginSessionView): UsageLimitSourceAccountLogin {
  const optional = {
    authorizeUrl: nonEmpty(view.authorizeUrl),
    userCode: nonEmpty(view.userCode),
    verificationUrl: nonEmpty(view.verificationUri),
    error:
      nonEmpty(view.error) ??
      (view.status === "cancelled" ? "The login was cancelled on the gateway." : undefined),
  };
  return {
    account: view.accountName,
    sessionId: view.sessionId,
    mode: view.method,
    state: loginState(view),
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(view.expiresAt)),
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };
}

/** Where to reach the gateway, and the operator's token for it. */
export interface IrisLoginTarget {
  readonly baseUrl: string;
  readonly token: Effect.Effect<string, UsageLimitSourceError>;
}

interface Tracked {
  readonly login: UsageLimitSourceAccountLogin;
  /** When this build first saw the login finished. */
  readonly endedAtMs?: number;
}

export const makeIrisAccountLogin = Effect.gen(function* () {
  const api = yield* makeIrisApi;
  const scope = yield* Effect.scope;
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<UsageLimitSourceId>(),
    PubSub.shutdown,
  );
  /** sourceId -> account -> latest view. */
  const logins = new Map<string, Map<string, Tracked>>();
  /** One poll per account; `owner` lets a finishing poll tell its own slot from a successor's. */
  const polls = new Map<string, { readonly fiber: Fiber.Fiber<void>; readonly owner: object }>();
  const pollKey = (sourceId: string, account: string) => `${sourceId}\u0000${account}`;

  const nowMs = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  const record = Effect.fn("IrisAccountLogin.record")(function* (
    sourceId: UsageLimitSourceId,
    login: UsageLimitSourceAccountLogin,
  ) {
    const accounts = logins.get(sourceId) ?? new Map<string, Tracked>();
    logins.set(sourceId, accounts);
    const previous = accounts.get(login.account);
    const endedAtMs = terminal(login.state) ? (previous?.endedAtMs ?? (yield* nowMs)) : undefined;
    accounts.set(login.account, endedAtMs === undefined ? { login } : { login, endedAtMs });
    if (previous === undefined || !Equal.equals(previous.login, login)) {
      yield* PubSub.publish(changes, sourceId);
    }
  });

  const forgetLogin = Effect.fn("IrisAccountLogin.forgetLogin")(function* (
    sourceId: UsageLimitSourceId,
    account: string,
  ) {
    const running = polls.get(pollKey(sourceId, account));
    polls.delete(pollKey(sourceId, account));
    if (running) yield* Fiber.interrupt(running.fiber);
    if (logins.get(sourceId)?.delete(account)) yield* PubSub.publish(changes, sourceId);
  });

  /** One relogin procedure; answers the session view the gateway returned. */
  const call = Effect.fn("IrisAccountLogin.call")(function* (
    target: IrisLoginTarget,
    procedure: string,
    payload: unknown,
  ): Effect.fn.Return<UsageLimitSourceAccountLogin, IrisReadError | UsageLimitSourceError> {
    const token = yield* target.token;
    const body = yield* api.call(target.baseUrl, token, procedure, payload, CALL);
    const reply = yield* decodeSessionReply(body).pipe(
      Effect.mapError(
        (cause) => new IrisReadError({ detail: "The gateway's login was not understood.", cause }),
      ),
    );
    return toLogin("session" in reply ? reply.session : reply);
  });

  const asSourceError = (error: IrisReadError | UsageLimitSourceError) =>
    error._tag === "UsageLimitSourceError"
      ? error
      : new UsageLimitSourceError({ detail: error.detail });

  /**
   * Re-reads a device login until it finishes. A read that fails is retried
   * at the next tick: the gateway keeps the session for its whole lifetime,
   * so one dropped answer is not the end of the login.
   */
  const poll = Effect.fn("IrisAccountLogin.poll")(
    function* (
      sourceId: UsageLimitSourceId,
      target: IrisLoginTarget,
      login: UsageLimitSourceAccountLogin,
      _owner: object,
    ) {
      while (true) {
        yield* Effect.sleep(POLL_EVERY);
        const read = yield* call(target, "gateway.pollReloginDevice", {
          sessionId: login.sessionId,
        }).pipe(Effect.result);
        if (read._tag === "Failure") {
          // The gateway forgot the session, so it is over.
          if (read.failure._tag === "IrisReadError" && read.failure.code === "session_not_found") {
            yield* record(sourceId, { ...login, state: "expired", error: "The login timed out." });
            return;
          }
          continue;
        }
        yield* record(sourceId, read.success);
        if (terminal(read.success.state)) return;
      }
    },
    (effect, sourceId, _target, login, owner) =>
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const key = pollKey(sourceId, login.account);
            // Only the poll that still owns the slot clears it.
            if (polls.get(key)?.owner === owner) polls.delete(key);
          }),
        ),
      ),
  );

  const run = Effect.fn("IrisAccountLogin.run")(function* (
    sourceId: UsageLimitSourceId,
    input: UsageLimitSourceAccountLoginInput,
    target: IrisLoginTarget,
  ): Effect.fn.Return<UsageLimitSourceAccountLoginResult, UsageLimitSourceError> {
    const current = logins.get(sourceId)?.get(input.account)?.login;
    switch (input.action) {
      case "start": {
        const started = yield* call(target, "gateway.startRelogin", {
          accountName: input.account,
        }).pipe(Effect.mapError(asSourceError));
        const key = pollKey(sourceId, input.account);
        const previous = polls.get(key);
        polls.delete(key);
        if (previous) yield* Fiber.interrupt(previous.fiber);
        yield* record(sourceId, started);
        if (started.mode === "device" && !terminal(started.state)) {
          const owner = {};
          const fiber = yield* Effect.forkIn(poll(sourceId, target, started, owner), scope);
          polls.set(key, { fiber, owner });
        }
        return { login: started };
      }
      case "submit": {
        if (!current) {
          return yield* new UsageLimitSourceError({ detail: "No login is open for that account." });
        }
        const submitted = yield* call(target, "gateway.submitReloginCode", {
          sessionId: current.sessionId,
          codeOrUrl: input.code,
        }).pipe(Effect.result);
        if (submitted._tag === "Success") {
          yield* record(sourceId, submitted.success);
          return { login: submitted.success };
        }
        const failure = submitted.failure;
        // A code the provider refused (or a login as the wrong account) is the
        // session's news, not the end of it: the user can paste another.
        if (failure._tag === "IrisReadError" && failure.code !== undefined && !failure.transient) {
          const { errorCode: _code, error: _error, ...rest } = current;
          const refused = { ...rest, errorCode: failure.code, error: failure.detail };
          yield* record(sourceId, refused);
          return { login: refused };
        }
        return yield* asSourceError(failure);
      }
      case "cancel": {
        if (current && !terminal(current.state)) {
          // Best effort: a session the gateway already forgot is as cancelled as it gets.
          yield* call(target, "gateway.cancelRelogin", { sessionId: current.sessionId }).pipe(
            Effect.ignore,
          );
        }
        yield* forgetLogin(sourceId, input.account);
        return {};
      }
    }
  });

  /** The logins to publish on a source's snapshot, minus ones finished a while ago. */
  const sessions = Effect.fn("IrisAccountLogin.sessions")(function* (sourceId: UsageLimitSourceId) {
    const now = yield* nowMs;
    const accounts = logins.get(sourceId);
    if (!accounts) return [];
    for (const [account, tracked] of accounts) {
      if (tracked.endedAtMs !== undefined && now - tracked.endedAtMs > KEEP_FINISHED_MS) {
        accounts.delete(account);
      }
    }
    return [...accounts.values()].map((tracked) => tracked.login);
  });

  /** A removed source takes its logins with it. */
  const forget = Effect.fn("IrisAccountLogin.forget")(function* (sourceId: UsageLimitSourceId) {
    for (const account of logins.get(sourceId)?.keys() ?? []) {
      yield* forgetLogin(sourceId, account);
    }
    logins.delete(sourceId);
  });

  return {
    run,
    sessions,
    forget,
    get changes() {
      return Stream.fromPubSub(changes);
    },
  };
});

export type IrisAccountLogin = Effect.Success<typeof makeIrisAccountLogin>;
