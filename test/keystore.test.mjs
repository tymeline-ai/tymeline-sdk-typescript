/** OS-keychain storage tests: mock keyring, no real keychain/key. */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  InMemoryKeyStore,
  KeyringKeyStore,
  deleteOpenRouterKey,
  loadOpenRouterKey,
  storeOpenRouterKey,
} from "../dist/index.js";

const FAKE_KEY = "sk-or-testonly-not-a-real-key";

function fakeKeyringModule() {
  const data = new Map();
  const calls = [];
  class Entry {
    constructor(service, account) {
      this.id = `${service}:${account}`;
      calls.push(["entry", service, account]);
    }
    setPassword(secret) { data.set(this.id, secret); }
    getPassword() { return data.get(this.id) ?? null; }
    deletePassword() { return data.delete(this.id); }
  }
  return { module: { Entry }, data, calls };
}

test("keyring store/load/delete", async () => {
  const { module, calls } = fakeKeyringModule();
  const store = new KeyringKeyStore(module);
  assert.equal(await storeOpenRouterKey(FAKE_KEY, { store }), "os-keychain");
  assert.deepEqual(calls[0], ["entry", "tymeline", "openrouter"]);
  assert.equal(await loadOpenRouterKey({ store }), FAKE_KEY);
  assert.ok(!String(store).includes(FAKE_KEY));
  assert.equal(await deleteOpenRouterKey({ store }), true);
  assert.equal(await loadOpenRouterKey({ store }), null);
  assert.equal(await deleteOpenRouterKey({ store }), false);
});

test("in-memory fallback warns once and redacts", async () => {
  const store = new InMemoryKeyStore();
  const warnings = [];
  const original = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const backend = await storeOpenRouterKey(FAKE_KEY, { store });
    assert.ok(backend.startsWith("in-memory"));
    await storeOpenRouterKey(FAKE_KEY, { store });
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /process memory only/);
  assert.ok(!warnings[0].includes(FAKE_KEY));
  assert.equal(await loadOpenRouterKey({ store }), FAKE_KEY);
  assert.ok(!String(store).includes(FAKE_KEY));
  assert.equal(await deleteOpenRouterKey({ store }), true);
});

test("empty key rejected", async () => {
  await assert.rejects(
    storeOpenRouterKey("  ", { store: new InMemoryKeyStore({ warn: false }) }),
    /API key is required/);
});
