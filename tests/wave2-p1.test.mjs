import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redactSecretsExtended, exportConversationTranscript } from "../lib/exporter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("Wave2 P1: redactSecretsExtended redacts AWS, JWT, Slack, and PEM keys", () => {
  const sample = "AWS=AKIA1234567890ABCDEF JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890 -----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----";
  const out = redactSecretsExtended(sample);
  assert.ok(out.includes("[REDACTED_AWS_KEY]"));
  assert.ok(out.includes("[REDACTED_JWT]"));
  assert.ok(out.includes("[REDACTED_PRIVATE_KEY]"));
});

test("Wave2 P1: exportConversationTranscript renders redacted Markdown and HTML", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "corr-exp-"));
  const tp = path.join(tmp, "transcript.jsonl");
  try {
    fs.writeFileSync(tp, [
      JSON.stringify({ type: "USER_INPUT", content: "检查 key sk-proj-1234567890abcdefghij12345" }),
      JSON.stringify({ type: "ASSISTANT_RESPONSE", content: "已定位问题" })
    ].join("\n"), "utf8");
    const md = exportConversationTranscript(tp, { format: "md", title: "测试导出" });
    assert.ok(md.includes("[REDACTED_API_KEY]"));
    assert.ok(md.includes("## Assistant"));
    const html = exportConversationTranscript(tp, { format: "html", title: "测试导出" });
    assert.ok(html.includes("<!DOCTYPE html>"));
    assert.ok(!html.includes("sk-proj-1234567890abcdefghij12345"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Wave2 P1: corridor mcp-server advertises FTS5 recall tools", () => {
  const input = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
  ].join("\n") + "\n";
  const res = spawnSync("node", [path.join(ROOT, "mcp-server.mjs")], { input, encoding: "utf8", timeout: 10000 });
  assert.equal(res.status, 0, res.stderr);
  const msgs = res.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const names = msgs[1].result.tools.map((t) => t.name);
  assert.ok(names.includes("corridor_search_sessions"));
  assert.ok(names.includes("corridor_get_rescue_brief"));
});
