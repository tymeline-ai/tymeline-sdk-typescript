/** OS-keychain storage for SDK secrets (OpenRouter keys).
 *
 * Mirrors the Python SDK. If the optional `@napi-rs/keyring` package
 * is installed by the integrating app it is loaded dynamically and
 * the key goes to the OS keychain (macOS Keychain, Windows
 * Credential Manager, Linux Secret Service). Otherwise storage falls
 * back to process memory only, with a clear warning: the key is
 * never written to disk, Markdown, logs or string representations.
 * No new required dependency is added to the SDK.
 *
 * Keys are secrets that can spend the user's credits: never log or
 * include them in error messages.
 */

export const KEYSTORE_SERVICE = "tymeline";
export const DEFAULT_KEY_ACCOUNT = "openrouter";

export interface KeyStore {
  readonly backendName: string;
  set(account: string, secret: string): Promise<void>;
  get(account: string): Promise<string | null>;
  delete(account: string): Promise<boolean>;
}

export class InMemoryKeyStore implements KeyStore {
  readonly backendName = "in-memory (not persisted)";
  readonly #secrets = new Map<string, string>();
  #warn: boolean;

  constructor(options: { warn?: boolean } = {}) {
    this.#warn = options.warn ?? true;
  }

  toString(): string {
    return "InMemoryKeyStore(<redacted>)";
  }

  async set(account: string, secret: string): Promise<void> {
    if (this.#warn) {
      this.#warn = false;
      console.warn(
        "OS keychain unavailable: Tymeline SDK secret held in " +
          "process memory only and will not persist. Install " +
          "@napi-rs/keyring for OS-keychain storage.",
      );
    }
    this.#secrets.set(account, secret);
  }

  async get(account: string): Promise<string | null> {
    return this.#secrets.get(account) ?? null;
  }

  async delete(account: string): Promise<boolean> {
    return this.#secrets.delete(account);
  }
}

/** Shape of the optional @napi-rs/keyring Entry API we use. */
export interface KeyringEntryLike {
  setPassword(secret: string): void;
  getPassword(): string | null;
  deletePassword(): boolean;
}
export interface KeyringModuleLike {
  Entry: new (service: string, account: string) => KeyringEntryLike;
}

export class KeyringKeyStore implements KeyStore {
  readonly backendName = "os-keychain";
  readonly #module: KeyringModuleLike;
  readonly #service: string;

  constructor(module: KeyringModuleLike, service = KEYSTORE_SERVICE) {
    this.#module = module;
    this.#service = service;
  }

  toString(): string {
    return `KeyringKeyStore(service=${JSON.stringify(this.#service)})`;
  }

  async set(account: string, secret: string): Promise<void> {
    new this.#module.Entry(this.#service, account).setPassword(secret);
  }

  async get(account: string): Promise<string | null> {
    try {
      return new this.#module.Entry(this.#service, account).getPassword();
    } catch {
      return null;
    }
  }

  async delete(account: string): Promise<boolean> {
    try {
      return new this.#module.Entry(this.#service, account).deletePassword();
    } catch {
      return false;
    }
  }
}

export async function defaultKeyStore(): Promise<KeyStore> {
  try {
    // Optional, app-installed; absent in browser/edge runtimes.
    const specifier = "@napi-rs/keyring";
    const mod = (await import(/* @vite-ignore */ specifier)) as
      KeyringModuleLike;
    if (mod && typeof mod.Entry === "function") {
      return new KeyringKeyStore(mod);
    }
  } catch {
    // fall through to in-memory
  }
  return new InMemoryKeyStore();
}

// -- OpenRouter key helpers ---------------------------------------------------

export async function storeOpenRouterKey(
  apiKey: string,
  options: { store?: KeyStore; account?: string } = {},
): Promise<string> {
  if (!apiKey?.trim()) throw new Error("an OpenRouter API key is required");
  const store = options.store ?? (await defaultKeyStore());
  await store.set(options.account ?? DEFAULT_KEY_ACCOUNT, apiKey);
  return store.backendName;
}

export async function loadOpenRouterKey(
  options: { store?: KeyStore; account?: string } = {},
): Promise<string | null> {
  const store = options.store ?? (await defaultKeyStore());
  return store.get(options.account ?? DEFAULT_KEY_ACCOUNT);
}

export async function deleteOpenRouterKey(
  options: { store?: KeyStore; account?: string } = {},
): Promise<boolean> {
  const store = options.store ?? (await defaultKeyStore());
  return store.delete(options.account ?? DEFAULT_KEY_ACCOUNT);
}
