// 苍蓝回廊 · 接收苍蓝罗盘红线抢救交接桥（Wave 3）
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HANDOFF_TTL_MS = 15 * 60 * 1000;

export function defaultHandoffPath() {
  if (process.env.AZURE_CORRIDOR_HANDOFF_PATH) {
    return path.resolve(process.env.AZURE_CORRIDOR_HANDOFF_PATH);
  }
  return path.join(os.homedir(), ".gemini", "azure-corridor-handoff.json");
}

export function readPendingHandoff({ handoffPath = defaultHandoffPath(), nowMs = Date.now(), maxAgeMs = HANDOFF_TTL_MS } = {}) {
  try {
    if (!fs.existsSync(handoffPath)) return null;
    const raw = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
    if (!raw || !raw.conversationId) return null;
    const age = nowMs - Number(raw.createdAt || 0);
    if (age > maxAgeMs) return null;
    return raw;
  } catch {
    return null;
  }
}

export function consumePendingHandoff({ handoffPath = defaultHandoffPath() } = {}) {
  const item = readPendingHandoff({ handoffPath });
  try {
    if (fs.existsSync(handoffPath)) fs.unlinkSync(handoffPath);
  } catch {}
  return item;
}
