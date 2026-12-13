/**
 * OAuth 2.0 + PKCE helpers for human principals.
 *
 * Humans authorise through the browser flow; agents keep using scoped
 * API keys. The helpers here cover the client side of the
 * authorisation-code flow with PKCE (S256):
 *
 * 1. `startAuthorization` builds the `/oauth/authorize` URL plus the
 *    PKCE pair and `state` value to keep for the callback.
 * 2. Send the human's browser to that URL; the server redirects back to
 *    `redirectUri` with `code` and `state` (verify the state).
 * 3. `exchangeCode` swaps the code for an access/refresh token pair.
 * 4. `refreshTokens` rotates the pair when the access token expires;
 *    `revokeToken` revokes a token at sign-out.
 *
 * Refresh tokens rotate: every refresh returns a new refresh token and
 * invalidates the old one, so callers must persist the newest pair (the
 * client's `onTokenRefresh` callback exists for exactly that).
 *
 * Scopes: `read`, `write`, `promote-propose` and `promote`. `promote`
 * is human-only ; agents may at most hold
 * `promote-propose`.
 */

import { createHash, randomBytes } from "node:crypto";

import { TymelineNetworkError, errorFromHttp } from "./errors.js";
import type {
  FetchFn,
  FetchResponseLike,
  Scope,
  TokenResponse,
} from "./types.js";
import { USER_AGENT } from "./version.js";

export const OAUTH_SCOPES = [
  "read",
  "write",
  "promote-propose",
  "promote",
] as const;

export interface PKCEPair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

export interface AuthorizationRequest {
  url: string;
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}

export interface AuthorizeUrlOptions {
  clientId: string;
  redirectUri: string;
  /** Scope names, or a space-separated scope string. */
  scopes?: Scope[] | string;
  state?: string;
  codeChallenge?: string;
  codeVerifier?: string;
  extraParams?: Record<string, string>;
}

export interface StartAuthorizationOptions {
  clientId: string;
  redirectUri: string;
  scopes?: Scope[] | string;
  state?: string;
}

export interface OAuthRequestOptions {
  /** Injectable fetch implementation; defaults to the global fetch. */
  fetchFn?: FetchFn;
  /** Per-request timeout in milliseconds. Default 10000. */
  timeoutMs?: number;
}

export interface ExchangeCodeOptions extends OAuthRequestOptions {
  code: string;
  redirectUri: string;
  clientId: string;
  codeVerifier: string;
}

export interface RefreshTokensOptions extends OAuthRequestOptions {
  refreshToken: string;
  clientId: string;
}

export interface RevokeTokenOptions extends OAuthRequestOptions {
  token: string;
  clientId?: string;
  tokenTypeHint?: string;
}

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

/** Return the S256 code challenge for a PKCE verifier (RFC 7636). */
export function codeChallengeFor(codeVerifier: string): string {
  const verifier = String(codeVerifier);
  if (!VERIFIER_RE.test(verifier)) {
    throw new TypeError(
      "codeVerifier must be 43-128 characters from [A-Za-z0-9-._~]",
    );
  }
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Generate a fresh PKCE pair with a 64-character verifier. */
export function generatePkcePair(): PKCEPair {
  const codeVerifier = randomBytes(48).toString("base64url");
  return {
    codeVerifier,
    codeChallenge: codeChallengeFor(codeVerifier),
    codeChallengeMethod: "S256",
  };
}

function scopeString(scopes: Scope[] | string | undefined): string | undefined {
  if (scopes === undefined) return undefined;
  if (typeof scopes === "string") return scopes || undefined;
  const joined = scopes.map(String).join(" ");
  return joined || undefined;
}

/**
 * Build the `GET /oauth/authorize` URL for the browser flow. PKCE is
 * mandatory: pass `codeChallenge` (from `generatePkcePair`) or
 * `codeVerifier` to derive it.
 */
export function buildAuthorizeUrl(
  baseUrl: string,
  options: AuthorizeUrlOptions,
): string {
  let codeChallenge = options.codeChallenge;
  if (codeChallenge === undefined) {
    if (options.codeVerifier === undefined) {
      throw new TypeError(
        "PKCE is required: pass codeChallenge or codeVerifier",
      );
    }
    codeChallenge = codeChallengeFor(options.codeVerifier);
  }
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  const scope = scopeString(options.scopes);
  if (scope) url.searchParams.set("scope", scope);
  if (options.state !== undefined) url.searchParams.set("state", options.state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [key, value] of Object.entries(options.extraParams ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/**
 * Start the flow: fresh PKCE pair, state (generated when omitted) and
 * the authorise URL, bundled for the caller to keep until the redirect
 * callback arrives.
 */
export function startAuthorization(
  baseUrl: string,
  options: StartAuthorizationOptions,
): AuthorizationRequest {
  const pair = generatePkcePair();
  const state = options.state ?? randomBytes(16).toString("base64url");
  const url = buildAuthorizeUrl(baseUrl, {
    clientId: options.clientId,
    redirectUri: options.redirectUri,
    scopes: options.scopes,
    state,
    codeChallenge: pair.codeChallenge,
  });
  return {
    url,
    codeVerifier: pair.codeVerifier,
    codeChallenge: pair.codeChallenge,
    state,
  };
}

// -- token endpoint plumbing ---------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBody(
  response: FetchResponseLike,
): Promise<{ parsed: unknown; rawText: string; isJson: boolean }> {
  if (typeof response.text === "function") {
    const rawText = await response.text();
    if (!rawText) return { parsed: undefined, rawText, isJson: false };
    try {
      return { parsed: JSON.parse(rawText) as unknown, rawText, isJson: true };
    } catch {
      return { parsed: undefined, rawText, isJson: false };
    }
  }
  if (typeof response.json === "function") {
    try {
      return { parsed: await response.json(), rawText: "", isJson: true };
    } catch {
      return { parsed: undefined, rawText: "", isJson: false };
    }
  }
  return { parsed: undefined, rawText: "", isJson: false };
}

async function postForm(
  baseUrl: string,
  path: string,
  form: Record<string, string>,
  options: OAuthRequestOptions,
): Promise<Record<string, unknown>> {
  const fetchFn: FetchFn =
    options.fetchFn ??
    ((url, init) => globalThis.fetch(url, init) as Promise<FetchResponseLike>);
  const timeoutMs = options.timeoutMs ?? 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: FetchResponseLike;
  try {
    response = await fetchFn(`${baseUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      body: new URLSearchParams(form).toString(),
      signal: controller.signal,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name: "";
    const message =
      name === "AbortError"
        ? `request timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
    throw new TymelineNetworkError(message, { cause: error });
  } finally {
    clearTimeout(timer);
  }
  const { parsed, rawText, isJson } = await readBody(response);
  if (response.status >= 200 && response.status < 300) {
    if (!rawText && !isJson) return {};
    if (isJson) return isPlainObject(parsed) ? parsed: { result: parsed };
    return { raw_text: rawText };
  }
  const errorBody = isPlainObject(parsed)
    ? parsed
    : rawText
      ? { message: rawText.trim().slice(0, 300) }
      : {};
  throw errorFromHttp(response.status, errorBody, response.headers);
}

/** Exchange an authorisation code for a token pair. */
export async function exchangeCode(
  baseUrl: string,
  options: ExchangeCodeOptions,
): Promise<TokenResponse> {
  return (await postForm(
    baseUrl,
    "/oauth/token",
    {
      grant_type: "authorization_code",
      code: options.code,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: options.codeVerifier,
    },
    options,
  )) as TokenResponse;
}

/** Rotate a refresh token into a fresh access/refresh pair. */
export async function refreshTokens(
  baseUrl: string,
  options: RefreshTokensOptions,
): Promise<TokenResponse> {
  return (await postForm(
    baseUrl,
    "/oauth/token",
    {
      grant_type: "refresh_token",
      refresh_token: options.refreshToken,
      client_id: options.clientId,
    },
    options,
  )) as TokenResponse;
}

/** Revoke an access or refresh token (RFC 7009 form body). */
export async function revokeToken(
  baseUrl: string,
  options: RevokeTokenOptions,
): Promise<Record<string, unknown>> {
  const form: Record<string, string> = { token: options.token };
  if (options.clientId !== undefined) form.client_id = options.clientId;
  if (options.tokenTypeHint !== undefined)
    form.token_type_hint = options.tokenTypeHint;
  return postForm(baseUrl, "/oauth/revoke", form, options);
}
