import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readPendingHandoff, consumePendingHandoff } from "../lib/handoff-bridge.mjs";

test("Wave3: corridor reads and consumes compass rescue handoff while ignoring expired entries", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "corr-handoff-"));
  const hp = path.join(tmp, "handoff.json");
  try {
    fs.writeFileSync(hp, JSON.stringify({ conversationId: "conv-99", createdAt: Date.now() }), "utf8");
    const pending = readPendingHandoff({ handoffPath: hp });
    assert.equal(pending.conversationId, "conv-99");
    const consumed = consumePendingHandoff({ handoffPath: hp });
    assert.equal(consumed.conversationId, "conv-99");
    assert.equal(fs.existsSync(hp), false);

    // 真正构造过期记录（20 分钟前 > 15 分钟 TTL），断言返回 null
    fs.writeFileSync(
      hp,
      JSON.stringify({ conversationId: "conv-expired", createdAt: Date.now() - 20 * 60 * 1000 }),
      "utf8"
    );
    assert.equal(readPendingHandoff({ handoffPath: hp }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
