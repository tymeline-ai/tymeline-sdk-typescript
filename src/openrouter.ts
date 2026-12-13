/**
 * "Connect OpenRouter" — OAuth PKCE + chat transport.
 *
 * Mirrors the Python SDK. Implements OpenRouter's documented PKCE flow
 * (https://openrouter.ai/docs/guides/overview/auth/oauth, checked
 * 2026-12-10): authorise at https://openrouter.ai/auth with an S256
 * code_challenge and a callback_url (localhost on any port supported),
 * or omit callback_url for the headless copy-code flow; then POST
 * {code, code_verifier, code_challenge_method} to
 * https://openrouter.ai/api/v1/auth/keys to receive a user-controlled
 * API key billed to the user's own credits.
 *
 * Key handling: held in memory only, never logged, never written to
 * memory files, never persisted in browser storage. Persist it with
 * keystore.ts (OS keychain via optional @napi-rs/keyring; warned
 * in-memory fallback otherwise).
 *
 * Chat requests always carry Tymeline attribution and the Private
 * routing profile (zdr: true, data_collection: "deny"); options cannot
 * weaken them. Auto Router (openrouter/auto) is the default model.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { TymelineError } from "./errors.js";
import { generatePkcePair } from "./oauth.js";
import type { FetchFn } from "./types.js";

export const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_DEFAULT_MODEL = "openrouter/auto";
export const ATTRIBUTION_REFERER = "https://www.tymelineai.com";
export const ATTRIBUTION_TITLE = "Tymeline";
export const ATTRIBUTION_CATEGORIES = "personal-agent,cli-agent";
export const DEFAULT_KEY_LABEL = "Tymeline";

export interface OpenRouterConnectRequest {
  url: string;
  codeVerifier: string;
  codeChallenge: string;
  state: string | null;
  callbackUrl: string | null;
  headless: boolean;
}

export interface StartOpenRouterConnectOptions {
  /** Omit for headless copy-code mode. */
  callbackUrl?: string | null;
  keyLabel?: string | null;
  state?: string;
  authUrl?: string;
}

export function startOpenRouterConnect(
  options: StartOpenRouterConnectOptions = {},
): OpenRouterConnectRequest {
  const pair = generatePkcePair();
  const params = new URLSearchParams();
  const callbackUrl = options.callbackUrl ?? null;
  let state: string | null = null;
  if (callbackUrl) {
    params.set("callback_url", callbackUrl);
    state = options.state ?? randomState();
  }
  params.set("code_challenge", pair.codeChallenge);
  params.set("code_challenge_method", "S256");
  if (state) params.set("state", state);
  const keyLabel = options.keyLabel ?? DEFAULT_KEY_LABEL;
  if (keyLabel) params.set("key_label", keyLabel);
  const authUrl = options.authUrl ?? OPENROUTER_AUTH_URL;
  return {
    url: `${authUrl}?${params.toString()}`,
    codeVerifier: pair.codeVerifier,
    codeChallenge: pair.codeChallenge,
    state,
    callbackUrl,
    headless: callbackUrl === null,
  };
}

function randomState(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

export interface OpenRouterRequestOptions {
  fetchFn?: FetchFn;
  baseUrl?: string;
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  fetchFn: FetchFn,
): Promise<{ status: number; data: Record<string, unknown> }> {
  let response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new TymelineError(
      `OpenRouter request failed: ${err instanceof Error ? err.message: "network error"}`,
      { code: "openrouter_network_error" },
    );
  }
  let data: Record<string, unknown> = {};
  try {
    const parsed = (await response.json?.()) as unknown;
    if (parsed && typeof parsed === "object") {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }
  return { status: response.status, data };
}

function errorMessage(data: Record<string, unknown>, fallback: string): string {
  const err = data["error"];
  if (err && typeof err === "object") {
    const message = (err as Record<string, unknown>)["message"];
    if (typeof message === "string" && message) return message;
  }
  if (typeof err === "string" && err) return err;
  return fallback;
}

export class OpenRouterConnection {
  readonly #apiKey: string;
  readonly raw: Record<string, unknown>;

  constructor(apiKey: string, raw: Record<string, unknown> = {}) {
    this.#apiKey = apiKey;
    this.raw = raw;
  }

  /** The user's key. Handle as a secret; never log or persist plainly. */
  get apiKey(): string {
    return this.#apiKey;
  }

  transport(options: OpenRouterTransportOptions = {}): OpenRouterTransport {
    return new OpenRouterTransport(this.#apiKey, options);
  }

  toString(): string {
    return "OpenRouterConnection(apiKey=<redacted>)";
  }
}

export async function exchangeOpenRouterCode(
  code: string,
  codeVerifier: string,
  options: OpenRouterRequestOptions = {},
): Promise<OpenRouterConnection> {
  if (!code?.trim()) throw new Error("an authorisation code is required");
  if (!codeVerifier?.trim()) {
    throw new Error("the PKCE code_verifier is required");
  }
  const fetchFn = options.fetchFn ?? (globalThis.fetch as FetchFn);
  const baseUrl = (options.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/$/, "");
  const { status, data } = await postJson(
    `${baseUrl}/auth/keys`,
    {
      code: code.trim(),
      code_verifier: codeVerifier,
      code_challenge_method: "S256",
    },
    {
      "Content-Type": "application/json",
      "HTTP-Referer": ATTRIBUTION_REFERER,
      "X-OpenRouter-Title": ATTRIBUTION_TITLE,
      "X-OpenRouter-Categories": ATTRIBUTION_CATEGORIES,
    },
    fetchFn,
  );
  if (status >= 400) {
    throw new TymelineError(
      errorMessage(data, `OpenRouter code exchange failed (HTTP ${status})`),
      { status, code: "openrouter_exchange_failed" },
    );
  }
  const key = data["key"];
  if (typeof key !== "string" || !key) {
    throw new TymelineError("OpenRouter exchange returned no API key", {
      status,
      code: "invalid_response",
    });
  }
  return new OpenRouterConnection(key, data);
}

export interface ConnectLocalhostOptions extends OpenRouterRequestOptions {
  /** Injectable for tests/UIs; defaults to doing nothing (caller opens). */
  openBrowser?: (url: string) => void | Promise<void>;
  timeoutMs?: number;
  keyLabel?: string | null;
}

export async function connectOpenRouterLocalhost(
  options: ConnectLocalhostOptions = {},
): Promise<OpenRouterConnection> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  let resolveCallback!: (q: URLSearchParams) => void;
  const callback = new Promise<URLSearchParams>((resolve) => {
    resolveCallback = resolve;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><title>Tymeline</title><p>OpenRouter connected. " +
        "You can close this tab and return to Tymeline.</p>",
    );
    resolveCallback(url.searchParams);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", resolve),
  );
  try {
    const port = (server.address() as AddressInfo).port;
    const request = startOpenRouterConnect({
      callbackUrl: `http://localhost:${port}/callback`,
      keyLabel: options.keyLabel,
    });
    await options.openBrowser?.(request.url);
    const params = await Promise.race([
      callback,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new TymelineError(
                "no authorisation code received on the localhost " +
                  "callback (timed out or the user did not authorise)",
                { code: "openrouter_connect_timeout" },
              ),
            ),
          timeoutMs,
        ),
      ),
    ]);
    const code = params.get("code");
    if (!code) {
      throw new TymelineError("callback carried no authorisation code", {
        code: "openrouter_connect_timeout",
      });
    }
    if (params.get("state") !== request.state) {
      throw new TymelineError(
        "OAuth state mismatch on callback — refusing to exchange",
        { code: "openrouter_state_mismatch" },
      );
    }
    return await exchangeOpenRouterCode(code, request.codeVerifier, options);
  } finally {
    server.close();
  }
}

export interface ConnectHeadlessOptions extends OpenRouterRequestOptions {
  prompt: (text: string) => string | Promise<string>;
  show?: (text: string) => void;
  keyLabel?: string | null;
}

export async function connectOpenRouterHeadless(
  options: ConnectHeadlessOptions,
): Promise<OpenRouterConnection> {
  const request = startOpenRouterConnect({ keyLabel: options.keyLabel });
  const show = options.show ?? ((text: string) => console.log(text));
  show(
    "Open this URL, authorise Tymeline in your OpenRouter account, " +
      "then paste the code it displays (single-use, expires in 10 minutes):",
  );
  show(request.url);
  const code = await options.prompt("Authorisation code: ");
  return exchangeOpenRouterCode(code, request.codeVerifier, options);
}

// -- chat transport -----------------------------------------------------------

export interface ChatMessage {
  role: string;
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  fallbackModels?: string[];
  /** Price caps (USD per million tokens) for cheap-tier work such as
   * memory-maintenance jobs; sent as provider.max_price. Caps only
   * ever tighten routing — they cannot weaken the Private profile. */
  maxPricePrompt?: number;
  maxPriceCompletion?: number;
  /** Structured output: an OpenAI-style response_format object. Pair
   * with requireParameters so only endpoints honouring it are used. */
  responseFormat?: Record<string, unknown>;
  requireParameters?: boolean;
}

export interface ChatResult {
  content: string;
  model: string;
  usage: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface OpenRouterTransportOptions extends OpenRouterRequestOptions {
  providerAllowlist?: string[];
}

export class OpenRouterTransport {
  readonly #apiKey: string;
  readonly #fetchFn: FetchFn;
  readonly #baseUrl: string;
  readonly #providerAllowlist: string[];

  constructor(apiKey: string, options: OpenRouterTransportOptions = {}) {
    if (!apiKey?.trim()) throw new Error("an OpenRouter API key is required");
    this.#apiKey = apiKey;
    this.#fetchFn = options.fetchFn ?? (globalThis.fetch as FetchFn);
    this.#baseUrl = (options.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/$/, "");
    this.#providerAllowlist = [...(options.providerAllowlist ?? [])];
  }

  toString(): string {
    return "OpenRouterTransport(apiKey=<redacted>)";
  }

  async chat(
    model: string | null,
    messages: ChatMessage[],
    options: ChatOptions = {},
  ): Promise<ChatResult> {
    if (!messages?.length) throw new Error("at least one message is required");
    const provider: Record<string, unknown> = {
      zdr: true,
      data_collection: "deny",
    };
    const maxPrice: Record<string, number> = {};
    if (options.maxPricePrompt !== undefined) {
      maxPrice["prompt"] = options.maxPricePrompt;
    }
    if (options.maxPriceCompletion !== undefined) {
      maxPrice["completion"] = options.maxPriceCompletion;
    }
    if (Object.keys(maxPrice).length) provider["max_price"] = maxPrice;
    if (options.requireParameters) provider["require_parameters"] = true;
    if (this.#providerAllowlist.length) {
      provider["only"] = [...this.#providerAllowlist];
      provider["allow_fallbacks"] = false;
    }
    const body: Record<string, unknown> = {
      model: model ?? OPENROUTER_DEFAULT_MODEL,
      messages,
      provider,
    };
    if (options.fallbackModels?.length) {
      body["models"] = [body["model"], ...options.fallbackModels];
    }
    if (options.temperature !== undefined) {
      body["temperature"] = options.temperature;
    }
    if (options.maxTokens !== undefined) body["max_tokens"] = options.maxTokens;
    if (options.responseFormat !== undefined) {
      body["response_format"] = options.responseFormat;
    }
    const { status, data } = await postJson(
      `${this.#baseUrl}/chat/completions`,
      body,
      {
        Authorization: `Bearer ${this.#apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": ATTRIBUTION_REFERER,
        "X-OpenRouter-Title": ATTRIBUTION_TITLE,
        "X-OpenRouter-Categories": ATTRIBUTION_CATEGORIES,
      },
      this.#fetchFn,
    );
    if (status >= 400) {
      throw new TymelineError(
        errorMessage(data, `OpenRouter request failed (HTTP ${status})`),
        { status, code: "openrouter_request_failed" },
      );
    }
    const choices = data["choices"] as
      | Array<{ message?: { content?: string } }>
      | undefined;
    return {
      content: choices?.[0]?.message?.content ?? "",
      model: typeof data["model"] === "string" ? data["model"] : "",
      usage: (data["usage"] as Record<string, unknown>) ?? {},
      raw: data,
    };
  }
}
