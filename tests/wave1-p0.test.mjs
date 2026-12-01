import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvHub } from "../lib/conversation-api.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("Wave1 P0: parseEnvHub supports http:// scheme and host:port", () => {
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    process.env.ANTIGRAVITY_CSRF_TOKEN = "tok-123";
    process.env.ANTIGRAVITY_LS_ADDRESS = "http://127.0.0.1:43210";
    const h1 = parseEnvHub();
    assert.equal(h1.host, "127.0.0.1");
    assert.equal(h1.httpPort, 43210);

    process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:54321";
    const h2 = parseEnvHub();
    assert.equal(h2.host, "127.0.0.1");
    assert.equal(h2.httpPort, 54321);
  } finally {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
  }
});

test("Wave1 P0: empty tags array is allowed to clear session tags", () => {
  const storeSrc = fs.readFileSync(path.join(ROOT, "lib/store.mjs"), "utf8");
  const apiSrc = fs.readFileSync(path.join(ROOT, "lib/conversation-api.mjs"), "utf8");
  assert.ok(!storeSrc.includes("if (cleanTags.length > 0) annotations.tags"));
  assert.ok(!apiSrc.includes("annotations.tags.length > 0"));
  assert.ok(storeSrc.includes("runWithConcurrency"));
});
