// oxlint-disable-next-line effecttsgo/node-builtin-import -- execFile runs the configured auth commands.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the streaming loopback proxy needs a raw Node HTTP server.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the proxy forwards upstream over raw Node HTTPS requests.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export interface AntigravityIrisBridge {
  readonly endpoint: string;
}

export class AntigravityIrisBridgeError extends Schema.TaggedError<
  AntigravityIrisBridgeError,
  { readonly brand: unique symbol }
>()("AntigravityIrisBridgeError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Google hosts that answer agy's placeholder token with 401. agy reacts by refreshing it at
 * Google, which fails, and its token source then refuses every request, CCPA ones included.
 * A refused tunnel is a transport error, which agy tolerates.
 */
const REFUSED_TUNNEL_HOSTS = new Set([
  "oauth2.googleapis.com",
  "www.googleapis.com",
  "aicode.googleapis.com",
]);

const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_TOKEN_TTL_MS = 4 * 60_000;
const AUTH_COMMAND_TIMEOUT_MS = 15_000;

/** Split a simple command string into [executable, ...args] without invoking a shell. */
export function parseAuthCommand(commandLine: string): readonly [string, ...string[]] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < commandLine.length) {
        current += commandLine[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  if (tokens.length === 0) return null;
  return [tokens[0]!, ...tokens.slice(1)];
}

/** Read a JWT's `exp` claim as Unix ms, or undefined for non-JWT tokens. */
export function jwtExpiresAtMs(token: string): number | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : undefined;
  } catch {
    return undefined;
  }
}

function runAuthCommand(
  parsed: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = parsed;
    NodeChildProcess.execFile(
      cmd,
      args,
      { env, timeout: AUTH_COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new AntigravityIrisBridgeError({
              detail: `Auth command "${cmd}" failed: ${stderr.trim() || error.message}`,
              cause: error,
            }),
          );
          return;
        }
        const token = stdout.trim();
        if (!token) {
          reject(
            new AntigravityIrisBridgeError({
              detail: `Auth command "${cmd}" returned an empty token.`,
            }),
          );
          return;
        }
        resolve(token);
      },
    );
  });
}

function copySafeHeaders(
  incoming: NodeHttp.IncomingHttpHeaders,
  token: string | undefined,
  upstreamHost: string,
): NodeHttp.OutgoingHttpHeaders {
  const out: NodeHttp.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (
      value === undefined ||
      lower === "host" ||
      lower === "connection" ||
      lower === "keep-alive" ||
      lower === "transfer-encoding" ||
      lower === "authorization" ||
      lower === "x-api-key" ||
      lower === "x-goog-api-key"
    ) {
      continue;
    }
    out[key] = value;
  }
  out.host = upstreamHost;
  if (token) {
    out.authorization = `Bearer ${token}`;
  }
  return out;
}

function tunnel(req: NodeHttp.IncomingMessage, client: NodeNet.Socket, head: Buffer): void {
  const target = URL.parse(`http://${req.url ?? ""}`);
  if (!target || REFUSED_TUNNEL_HOSTS.has(target.hostname)) {
    client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const upstream = NodeNet.connect(Number(target.port) || 443, host, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.byteLength > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
}

/**
 * Starts a scoped loopback HTTP bridge on `127.0.0.1:0` that forwards Antigravity CCPA requests
 * to `upstreamEndpoint`, injecting and auto-refreshing the bearer token printed by `authCommand`.
 * It is also agy's `HTTPS_PROXY`, tunnelling its other traffic except `REFUSED_TUNNEL_HOSTS`.
 */
export const acquireAntigravityIrisBridge = Effect.fn("acquireAntigravityIrisBridge")(
  function* (input: {
    readonly upstreamEndpoint: string;
    readonly authCommand?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchToken?: () => Promise<string>;
  }): Effect.fn.Return<AntigravityIrisBridge, AntigravityIrisBridgeError, Scope.Scope> {
    const clock = yield* Clock.Clock;
    const baseUrl = new URL(input.upstreamEndpoint.replace(/\/+$/, ""));
    const basePath = baseUrl.pathname.replace(/\/+$/, "");
    const env = input.env ?? process.env;
    const parsedCmd = input.authCommand?.trim() ? parseAuthCommand(input.authCommand.trim()) : null;
    if (input.authCommand?.trim() && !parsedCmd) {
      return yield* new AntigravityIrisBridgeError({
        detail: "Invalid Antigravity bearer token command.",
      });
    }

    let cachedToken: { value: string; expiresAtMs: number } | undefined;
    let inflightToken: Promise<string> | undefined;

    const getToken = async (forceRefresh = false): Promise<string | undefined> => {
      const fetcher =
        input.fetchToken ?? (parsedCmd ? () => runAuthCommand(parsedCmd, env) : undefined);
      if (!fetcher) return undefined;
      const now = clock.currentTimeMillisUnsafe();
      if (!forceRefresh && cachedToken && cachedToken.expiresAtMs > now + TOKEN_REFRESH_MARGIN_MS) {
        return cachedToken.value;
      }
      if (!inflightToken) {
        inflightToken = fetcher()
          .then((value) => {
            const expiresAtMs =
              jwtExpiresAtMs(value) ?? clock.currentTimeMillisUnsafe() + DEFAULT_TOKEN_TTL_MS;
            cachedToken = { value, expiresAtMs };
            return value;
          })
          .finally(() => {
            inflightToken = undefined;
          });
      }
      return inflightToken;
    };

    const forwardOnce = (
      req: NodeHttp.IncomingMessage,
      body: Buffer,
      token: string | undefined,
    ): Promise<NodeHttp.IncomingMessage> =>
      new Promise((resolve, reject) => {
        const targetPath = `${basePath}${req.url ?? "/"}`;
        const transport = baseUrl.protocol === "https:" ? NodeHttps : NodeHttp;
        const headers = copySafeHeaders(req.headers, token, baseUrl.host);
        headers["content-length"] = String(body.byteLength);
        const upstreamReq = transport.request(
          {
            protocol: baseUrl.protocol,
            hostname: baseUrl.hostname,
            port: baseUrl.port || (baseUrl.protocol === "https:" ? 443 : 80),
            method: req.method ?? "POST",
            path: targetPath,
            headers,
          },
          resolve,
        );
        upstreamReq.on("error", reject);
        if (body.byteLength > 0) upstreamReq.write(body);
        upstreamReq.end();
      });

    const server = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          new Promise<NodeHttp.Server>((resolve, reject) => {
            const srv = NodeHttp.createServer((req, res) => {
              const chunks: Buffer[] = [];
              req.on("data", (chunk: Buffer) => chunks.push(chunk));
              req.on("end", () => {
                const body = Buffer.concat(chunks);
                void (async () => {
                  try {
                    let token = await getToken(false);
                    let upstreamResp = await forwardOnce(req, body, token);
                    if (upstreamResp.statusCode === 401 && (parsedCmd || input.fetchToken)) {
                      upstreamResp.resume();
                      token = await getToken(true);
                      upstreamResp = await forwardOnce(req, body, token);
                    }
                    const respHeaders: NodeHttp.OutgoingHttpHeaders = {};
                    for (const [k, v] of Object.entries(upstreamResp.headers)) {
                      if (v !== undefined && k.toLowerCase() !== "transfer-encoding") {
                        respHeaders[k] = v;
                      }
                    }
                    res.writeHead(upstreamResp.statusCode ?? 502, respHeaders);
                    upstreamResp.pipe(res);
                  } catch (err) {
                    if (!res.headersSent) {
                      res.writeHead(502, { "content-type": "application/json" });
                      res.end(
                        JSON.stringify({
                          error: {
                            code: 502,
                            message:
                              err instanceof Error ? err.message : "Antigravity proxy bridge error",
                          },
                        }),
                      );
                    } else {
                      res.end();
                    }
                  }
                })();
              });
            });
            srv.on("connect", tunnel);
            srv.on("error", reject);
            srv.listen(0, "127.0.0.1", () => resolve(srv));
          }),
        catch: (cause) =>
          new AntigravityIrisBridgeError({
            detail:
              cause instanceof Error ? cause.message : "Could not start Antigravity proxy bridge.",
            cause,
          }),
      }),
      (srv) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              srv.close(() => resolve());
            }),
        ),
    );

    const address = server.address() as NodeNet.AddressInfo;
    return { endpoint: `http://127.0.0.1:${address.port}` } satisfies AntigravityIrisBridge;
  },
);
