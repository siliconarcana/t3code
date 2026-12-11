export interface OidcConfig {
  readonly issuer: string;
  readonly clientId: string;
}

export interface OidcTokenSet {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly idToken?: string | undefined;
  readonly expiresAt: number;
}

interface PendingPkceState {
  readonly verifier: string;
  readonly state: string;
  readonly returnTo: string;
  readonly redirectUri: string;
  readonly createdAt: number;
}

export type BrowserAuthResult =
  | { readonly status: "authenticated"; readonly tokens: OidcTokenSet }
  | { readonly status: "redirecting" }
  | { readonly status: "error"; readonly message: string };

const DEFAULT_OIDC_CONFIG: OidcConfig = {
  issuer: "https://auth.ainslies.us/realms/ainslies",
  clientId: "iris",
};

const STORAGE_TOKENS_KEY = "iris_oidc_tokens_v1";
const STORAGE_PKCE_KEY = "iris_oidc_pkce_v1";
const TOKEN_REFRESH_MARGIN_MS = 60_000;

let cachedConfig: OidcConfig | null = null;
let cachedTokens: OidcTokenSet | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let inflightRefresh: Promise<OidcTokenSet | null> | null = null;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function computePkceChallenge(verifier: string): Promise<string> {
  const encoded = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return base64UrlEncode(new Uint8Array(digest));
}

function readStorageJson<T>(key: string): T | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeStorageJson(key: string, value: unknown): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function removeStorageItem(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}

function setCachedTokens(tokens: OidcTokenSet | null): void {
  cachedTokens = tokens;
  if (tokens) {
    writeStorageJson(STORAGE_TOKENS_KEY, tokens);
    scheduleProactiveRefresh(tokens);
  } else {
    removeStorageItem(STORAGE_TOKENS_KEY);
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }
}

export function getAccessToken(): string | undefined {
  if (!cachedTokens && typeof window !== "undefined") {
    cachedTokens = readStorageJson<OidcTokenSet>(STORAGE_TOKENS_KEY);
  }
  if (!cachedTokens) return undefined;
  if (cachedTokens.expiresAt <= Date.now() + 5_000) return undefined;
  return cachedTokens.accessToken;
}

export async function discoverOidcConfig(fetcher: typeof fetch = fetch): Promise<OidcConfig> {
  if (cachedConfig) return cachedConfig;
  try {
    const res = await fetcher("/healthz", { headers: { accept: "application/json" } });
    if (res.ok) {
      const body = (await res.json()) as {
        readonly auth?: { readonly issuer?: string; readonly clientId?: string };
      };
      if (body.auth?.issuer && body.auth?.clientId) {
        cachedConfig = {
          issuer: body.auth.issuer.replace(/\/+$/u, ""),
          clientId: body.auth.clientId,
        };
        return cachedConfig;
      }
    }
  } catch {
    // Fall back to default Keycloak config.
  }
  cachedConfig = DEFAULT_OIDC_CONFIG;
  return cachedConfig;
}

function parseTokenPayload(raw: Record<string, unknown>, nowMs: number): OidcTokenSet | null {
  const accessToken = typeof raw.access_token === "string" ? raw.access_token : "";
  if (!accessToken) return null;
  const expiresInSec =
    typeof raw.expires_in === "number" && Number.isFinite(raw.expires_in) ? raw.expires_in : 300;
  const refreshToken = typeof raw.refresh_token === "string" ? raw.refresh_token : undefined;
  const idToken = typeof raw.id_token === "string" ? raw.id_token : undefined;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(idToken ? { idToken } : {}),
    expiresAt: nowMs + Math.max(30, expiresInSec) * 1_000,
  };
}

function scheduleProactiveRefresh(tokens: OidcTokenSet): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (!tokens.refreshToken) return;
  const delayMs = Math.max(5_000, tokens.expiresAt - Date.now() - TOKEN_REFRESH_MARGIN_MS);
  refreshTimer = setTimeout(() => {
    void refreshAccessToken();
  }, delayMs);
}

export async function refreshAccessToken(
  fetcher: typeof fetch = fetch,
): Promise<OidcTokenSet | null> {
  if (inflightRefresh) return inflightRefresh;
  const current = cachedTokens ?? readStorageJson<OidcTokenSet>(STORAGE_TOKENS_KEY);
  if (!current?.refreshToken) return null;

  inflightRefresh = (async () => {
    try {
      const config = await discoverOidcConfig(fetcher);
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: config.clientId,
        refresh_token: current.refreshToken!,
      });
      const res = await fetcher(`${config.issuer}/protocol/openid-connect/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      if (!res.ok) {
        setCachedTokens(null);
        return null;
      }
      const parsed = parseTokenPayload((await res.json()) as Record<string, unknown>, Date.now());
      if (!parsed) {
        setCachedTokens(null);
        return null;
      }
      const merged: OidcTokenSet = {
        ...parsed,
        refreshToken: parsed.refreshToken ?? current.refreshToken,
        idToken: parsed.idToken ?? current.idToken,
      };
      setCachedTokens(merged);
      return merged;
    } catch {
      return null;
    } finally {
      inflightRefresh = null;
    }
  })();

  return inflightRefresh;
}

export async function startBrowserLogin(returnTo?: string): Promise<void> {
  const config = await discoverOidcConfig();
  const verifier = randomBase64Url(32);
  const challenge = await computePkceChallenge(verifier);
  const state = randomBase64Url(16);
  const redirectUri = `${window.location.origin}/`;
  const targetPath =
    returnTo ?? `${window.location.pathname}${window.location.search}${window.location.hash}`;

  const pending: PendingPkceState = {
    verifier,
    state,
    returnTo: targetPath.startsWith("/") ? targetPath : "/",
    redirectUri,
    createdAt: Date.now(),
  };
  writeStorageJson(STORAGE_PKCE_KEY, pending);

  const authUrl = new URL(`${config.issuer}/protocol/openid-connect/auth`);
  authUrl.searchParams.set("client_id", config.clientId);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", "openid profile email");
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);

  window.location.assign(authUrl.toString());
}

export async function initializeBrowserAuth(
  fetcher: typeof fetch = fetch,
): Promise<BrowserAuthResult> {
  const url = new URL(window.location.href);
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const desc = url.searchParams.get("error_description") ?? oauthError;
    removeStorageItem(STORAGE_PKCE_KEY);
    return { status: "error", message: `Keycloak sign-in error: ${desc}` };
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (code && state) {
    const pending = readStorageJson<PendingPkceState>(STORAGE_PKCE_KEY);
    removeStorageItem(STORAGE_PKCE_KEY);
    if (!pending || pending.state !== state) {
      return {
        status: "error",
        message: "Sign-in session expired or state mismatch. Please sign in again.",
      };
    }

    const config = await discoverOidcConfig(fetcher);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.clientId,
      code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.verifier,
    });
    const res = await fetcher(`${config.issuer}/protocol/openid-connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => `HTTP ${res.status}`);
      return {
        status: "error",
        message: `Token exchange failed (${res.status}): ${detail}`,
      };
    }

    const tokens = parseTokenPayload((await res.json()) as Record<string, unknown>, Date.now());
    if (!tokens) {
      return { status: "error", message: "Keycloak token response missing access_token." };
    }
    setCachedTokens(tokens);

    // Clean OAuth query params from the address bar and restore original route.
    const cleanTarget = pending.returnTo.includes("code=") ? "/" : pending.returnTo;
    window.history.replaceState({}, "", cleanTarget || "/");
    return { status: "authenticated", tokens };
  }

  const existing = readStorageJson<OidcTokenSet>(STORAGE_TOKENS_KEY);
  if (existing) {
    if (existing.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
      setCachedTokens(existing);
      return { status: "authenticated", tokens: existing };
    }
    if (existing.refreshToken) {
      cachedTokens = existing;
      const refreshed = await refreshAccessToken(fetcher);
      if (refreshed) {
        return { status: "authenticated", tokens: refreshed };
      }
    }
  }

  await startBrowserLogin();
  return { status: "redirecting" };
}

export async function signOutBrowser(): Promise<void> {
  const tokens = cachedTokens ?? readStorageJson<OidcTokenSet>(STORAGE_TOKENS_KEY);
  setCachedTokens(null);
  removeStorageItem(STORAGE_PKCE_KEY);
  const config = await discoverOidcConfig();
  const logoutUrl = new URL(`${config.issuer}/protocol/openid-connect/logout`);
  logoutUrl.searchParams.set("client_id", config.clientId);
  logoutUrl.searchParams.set("post_logout_redirect_uri", `${window.location.origin}/`);
  if (tokens?.idToken) {
    logoutUrl.searchParams.set("id_token_hint", tokens.idToken);
  }
  window.location.assign(logoutUrl.toString());
}
