// 苍蓝回廊 · 异常会话一键隔离联动蓝汐记忆（lanxi-memory v2.3.0+ quarantinedSessions）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const SAFE_CID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function sanitizeCorridorSessionId(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "default" || !SAFE_CID_RE.test(s)) return "";
  return s;
}

export function defaultLanxiConfigPath() {
  const baseDir =
    process.env.LANXI_DATA_DIR ||
    path.join(process.env.USERPROFILE || os.homedir(), ".gemini", "lanxi-memory");
  return path.join(baseDir, "config.json");
}

function normalizeList(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const id = sanitizeCorridorSessionId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 读取蓝汐记忆当前的隔离会话黑名单（只读 fail-open）。
 */
export function readLanxiQuarantinedSessions({ lanxiConfigPath = defaultLanxiConfigPath() } = {}) {
  try {
    if (!fs.existsSync(lanxiConfigPath)) return [];
    const cfg = JSON.parse(fs.readFileSync(lanxiConfigPath, "utf8"));
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return [];
    return normalizeList(cfg.quarantinedSessions);
  } catch {
    return [];
  }
}

/**
 * 在蓝汐记忆 config.json 中原子写入/移除指定隔离会话 ID，绝不修改其他配置字段。
 */
export function setLanxiSessionQuarantine(
  conversationId,
  quarantined = true,
  { lanxiConfigPath = defaultLanxiConfigPath() } = {}
) {
  const cid = sanitizeCorridorSessionId(conversationId);
  if (!cid) {
    return { ok: false, error: "Invalid conversationId", quarantinedSessions: [] };
  }

  let cfg = {};
  if (fs.existsSync(lanxiConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lanxiConfigPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "Invalid lanxi config.json format", quarantinedSessions: [] };
      }
      cfg = parsed;
    } catch (err) {
      return { ok: false, error: `Failed to read lanxi config: ${err?.message || err}`, quarantinedSessions: [] };
    }
  }

  const current = normalizeList(cfg.quarantinedSessions);
  let next;
  if (quarantined) {
    next = current.includes(cid) ? current : [...current, cid];
  } else {
    next = current.filter((x) => x !== cid);
  }

  const nextCfg = {
    ...cfg,
    quarantinedSessions: next
  };

  let tmp = "";
  try {
    fs.mkdirSync(path.dirname(lanxiConfigPath), { recursive: true });
    tmp = `${lanxiConfigPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(nextCfg, null, 2) + "\n", "utf8");
    let renamed = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmp, lanxiConfigPath);
        renamed = true;
        break;
      } catch (e) {
        lastErr = e;
        if (e && (e.code === "EPERM" || e.code === "EBUSY") && attempt < 2) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
    if (!renamed && lastErr) throw lastErr;
    return {
      ok: true,
      conversationId: cid,
      quarantined: Boolean(quarantined),
      quarantinedSessions: next
    };
  } catch (err) {
    try {
      if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
    return {
      ok: false,
      error: `Failed to write lanxi config: ${err?.message || err}`,
      quarantinedSessions: current
    };
  }
}
