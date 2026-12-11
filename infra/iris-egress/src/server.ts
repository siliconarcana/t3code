import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";
import type * as NodeStreamWeb from "node:stream/web";
import * as NodeURL from "node:url";

export const EGRESS_REPLAY_WINDOW_MS = 30_000;

export const EGRESS_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "api.anthropic.com",
  "platform.claude.com",
  "chatgpt.com",
  "auth.openai.com",
  "api.openai.com",
  "openrouter.ai",
  "daily-cloudcode-pa.googleapis.com",
  "oauth2.googleapis.com",
  "www.googleapis.com",
]);

const STRIPPED_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "traceparent",
  "tracestate",
]);

export interface EgressServerOptions {
  readonly secret: string;
  readonly allowedHosts?: ReadonlySet<string>;
  readonly replayWindowMs?: number;
  readonly now?: () => number;
  readonly fetcher?: (input: string, init: RequestInit) => Promise<Response>;
}

const readHeader = (req: NodeHttp.IncomingMessage, name: string): string | undefined => {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
};

const verifySignature = (
  secret: string,
  method: string,
  target: string,
  ts: string,
  sigHex: string,
): boolean => {
  if (!/^[0-9a-f]{64}$/i.test(sigHex)) return false;
  const expected = NodeCrypto.createHmac("sha256", secret)
    .update(`${method}\n${target}\n${ts}`)
    .digest();
  const actual = Buffer.from(sigHex, "hex");
  return actual.byteLength === expected.byteLength && NodeCrypto.timingSafeEqual(expected, actual);
};

const filterHeaders = (
  source: NodeHttp.IncomingHttpHeaders,
  stripPrefixes: ReadonlyArray<string>,
): Headers => {
  const out = new Headers();
  for (const [key, value] of Object.entries(source)) {
    const lower = key.toLowerCase();
    if (
      value === undefined ||
      STRIPPED_HEADERS.has(lower) ||
      stripPrefixes.some((prefix) => lower.startsWith(prefix))
    ) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) out.append(key, item);
    } else {
      out.set(key, value);
    }
  }
  return out;
};

const writeJson = (res: NodeHttp.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export async function handleEgressRequest(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  options: EgressServerOptions,
): Promise<void> {
  if (req.url === "/healthz" && req.method === "GET") {
    writeJson(res, 200, { ok: true });
    return;
  }

  const target = readHeader(req, "x-iris-egress-target")?.trim();
  const ts = readHeader(req, "x-iris-egress-ts")?.trim();
  const sig = readHeader(req, "x-iris-egress-sig")?.trim();
  const method = readHeader(req, "x-iris-egress-method")?.trim().toUpperCase();

  if (!target || !ts || !sig || !method) {
    writeJson(res, 401, { error: "missing_egress_headers" });
    return;
  }

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(target);
  } catch {
    writeJson(res, 403, { error: "invalid_target" });
    return;
  }

  const allowedHosts = options.allowedHosts ?? EGRESS_ALLOWED_HOSTS;
  if (
    parsedTarget.protocol !== "https:" ||
    parsedTarget.username !== "" ||
    parsedTarget.password !== "" ||
    !allowedHosts.has(parsedTarget.hostname.toLowerCase())
  ) {
    writeJson(res, 403, { error: "host_not_allowed" });
    return;
  }

  const timestampMs = /^\d+$/.test(ts) ? Number(ts) : Number.NaN;
  const nowMs = (options.now ?? Date.now)();
  const windowMs = options.replayWindowMs ?? EGRESS_REPLAY_WINDOW_MS;
  if (!Number.isSafeInteger(timestampMs) || Math.abs(nowMs - timestampMs) > windowMs) {
    writeJson(res, 401, { error: "timestamp_out_of_window" });
    return;
  }

  if (!verifySignature(options.secret, method, target, ts, sig)) {
    writeJson(res, 401, { error: "invalid_signature" });
    return;
  }

  const upstreamHeaders = filterHeaders(req.headers, ["x-iris-egress-", "cf-", "fly-"]);
  const hasBody = method !== "GET" && method !== "HEAD";
  const fetcher = options.fetcher ?? fetch;

  const upstreamInit: RequestInit & { duplex?: "half" } = {
    method,
    headers: upstreamHeaders,
    redirect: "manual",
    ...(hasBody
      ? {
          body: NodeStream.Readable.toWeb(req) as unknown as BodyInit,
          duplex: "half",
        }
      : {}),
  };

  try {
    const upstream = await fetcher(target, upstreamInit);
    const responseHeaders: Record<string, string | Array<string>> = {};
    upstream.headers.forEach((value, key) => {
      if (!STRIPPED_HEADERS.has(key.toLowerCase())) {
        responseHeaders[key] = value;
      }
    });
    res.writeHead(upstream.status, responseHeaders);
    if (!upstream.body) {
      res.end();
      return;
    }
    const readable = NodeStream.Readable.fromWeb(
      upstream.body as unknown as NodeStreamWeb.ReadableStream,
    );
    await NodeStream.promises.pipeline(readable, res);
  } catch (error) {
    if (!res.headersSent) {
      writeJson(res, 502, {
        error: "upstream_fetch_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    } else {
      res.destroy();
    }
  }
}

export function createEgressServer(options: EgressServerOptions): NodeHttp.Server {
  return NodeHttp.createServer((req, res) => {
    void handleEgressRequest(req, res, options);
  });
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const secret = process.env.EGRESS_SHARED_SECRET?.trim();
  if (!secret) {
    throw new Error("EGRESS_SHARED_SECRET is required");
  }
  const port = Number(process.env.PORT ?? 8080);
  createEgressServer({ secret }).listen(port, "0.0.0.0", () => {
    console.log(`iris-egress listening on :${port}`);
  });
}
