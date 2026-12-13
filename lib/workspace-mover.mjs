import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync, backup } from "node:sqlite";

/**
 * 苍蓝回廊 · Antigravity 2.38+ 会话原地跨工作区移动（SQLite + Protobuf，零外部依赖）。
 *
 * 核心思路：Antigravity 把会话的工作区归属持久化在
 *   - conversations/<cid>.db  -> trajectory_metadata_blob(id='main')  (Protobuf)
 *   - conversation_summaries.db -> conversation_summaries.project_id / workspace_uris / raw_summary (Protobuf)
 *   - agyhub_summaries_proto.pb -> 顶层 repeated MapEntry{1: conversation_id, 2: raw_summary}
 * 通过无损 Protobuf wire-format 改写（保留未知字段原字节），配合一致性备份 + 自动回滚，
 * 实现“原地移动”，改完需重启 Antigravity 生效。
 */

const DEFAULT_ANTIGRAVITY_DIR = path.join(os.homedir(), ".gemini", "antigravity");
const DEFAULT_BACKUP_ROOT_DIR = path.join(
  os.homedir(), ".gemini", "antigravity", "plugin_data", "azure-corridor", "move-backups"
);

const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const BACKUP_ID_RE = /^[a-zA-Z0-9_-]+$/;
const OUTSIDE_OF_PROJECT = "outside-of-project";
const SUMMARIES_DB_NAME = "conversation_summaries.db";
const HUB_PROTO_NAME = "agyhub_summaries_proto.pb";

function conversationsDir(antigravityDir) {
  return path.join(antigravityDir, "conversations");
}

function summariesDbPath(antigravityDir) {
  return path.join(antigravityDir, SUMMARIES_DB_NAME);
}

function hubProtoPath(antigravityDir) {
  return path.join(antigravityDir, HUB_PROTO_NAME);
}

// ---------------------------------------------------------------------------
// 安全校验
// ---------------------------------------------------------------------------

export function isValidConversationId(id) {
  return CONVERSATION_ID_RE.test(String(id || ""));
}

/**
 * 将 file:///d%3A/... 还原为 file:///d:/...（仅还原盘符冒号，其余转义保持原样）。
 */
export function toPlainFolderUri(folderUri) {
  return String(folderUri || "").replace(/^file:\/\/\/([a-zA-Z])%3A/i, "file:///$1:");
}

// ---------------------------------------------------------------------------
// Protobuf wire-format 无损编解码（支持 wire types 0/1/2/5，未知字段原样保留）
// ---------------------------------------------------------------------------

function encodeVarint(value) {
  let v = typeof value === "bigint" ? value : BigInt(value);
  const out = [];
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let o = offset;
  for (;;) {
    if (o >= buf.length) throw new Error("Protobuf varint 越界");
    // varint 最长 10 字节（64 位）；超过即视为畸形数据，防止死循环/内存放大
    if (shift > 63n) throw new Error("Malformed protobuf varint");
    const b = buf[o++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return [result, o];
}

function makeTag(field, wireType) {
  return encodeVarint((field << 3) | wireType);
}

/** 解析为字段列表：{ field, wireType, value }，LD 类型 value 为 Buffer，其余为 BigInt。 */
export function parseProtoFields(buf) {
  const fields = [];
  let o = 0;
  while (o < buf.length) {
    let key;
    [key, o] = readVarint(buf, o);
    const field = Number(key >> 3n);
    const wireType = Number(key & 7n);
    if (field <= 0) throw new Error("Protobuf 非法 field number");
    if (wireType === 0) {
      let v;
      [v, o] = readVarint(buf, o);
      fields.push({ field, wireType, value: v });
    } else if (wireType === 1) {
      if (o + 8 > buf.length) throw new Error("Protobuf fixed64 越界");
      fields.push({ field, wireType, value: buf.readBigUInt64LE(o) });
      o += 8;
    } else if (wireType === 5) {
      if (o + 4 > buf.length) throw new Error("Protobuf fixed32 越界");
      fields.push({ field, wireType, value: buf.readUInt32LE(o) });
      o += 4;
    } else if (wireType === 2) {
      let len;
      [len, o] = readVarint(buf, o);
      if (o + Number(len) > buf.length) throw new Error("Protobuf length-delimited 越界");
      fields.push({ field, wireType, value: Buffer.from(buf.subarray(o, o + Number(len))) });
      o += Number(len);
    } else {
      throw new Error(`Protobuf 不支持的 wire type: ${wireType}`);
    }
  }
  return fields;
}

export function encodeProtoFields(fields) {
  const parts = [];
  for (const f of fields) {
    parts.push(makeTag(f.field, f.wireType));
    if (f.wireType === 0) {
      parts.push(encodeVarint(f.value));
    } else if (f.wireType === 1) {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(typeof f.value === "bigint" ? f.value : BigInt(f.value));
      parts.push(b);
    } else if (f.wireType === 5) {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(Number(f.value));
      parts.push(b);
    } else {
      const data = Buffer.isBuffer(f.value) ? f.value : Buffer.from(String(f.value), "utf8");
      parts.push(encodeVarint(data.length), data);
    }
  }
  return Buffer.concat(parts);
}

function ldString(field, text) {
  const data = Buffer.from(String(text ?? ""), "utf8");
  return { field, wireType: 2, value: data };
}

function ldBytes(field, data) {
  return { field, wireType: 2, value: Buffer.isBuffer(data) ? data : Buffer.from(data) };
}

function buildWorkspaceSubMessage(folderUri) {
  return encodeProtoFields([
    ldString(1, toPlainFolderUri(folderUri)),
    ldString(3, "")
  ]);
}

/** 在 anchorField 之后插入新字段；不存在 anchor 则追加到末尾。 */
function insertAfterField(fields, anchorField, newField) {
  const idx = fields.map((f) => f.field).lastIndexOf(anchorField);
  if (idx === -1) fields.push(newField);
  else fields.splice(idx + 1, 0, newField);
  return fields;
}

function assertRoundtrip(originalBuf, encodedBuf, label) {
  const reParsed = encodeProtoFields(parseProtoFields(encodedBuf));
  if (!reParsed.equals(encodedBuf)) {
    throw new Error(`${label} Protobuf 重编码校验失败`);
  }
  // 原始输入本身也必须可解析（防止把坏数据写回）
  encodeProtoFields(parseProtoFields(originalBuf));
}

// ---------------------------------------------------------------------------
// Protobuf 补丁
// ---------------------------------------------------------------------------

/**
 * 改写 TrajectoryMetadata（trajectory_metadata_blob.data）。
 * field 1 = WorkspaceSub{1: plainFolderUri, 3: ""}，field 7 = folderUri，
 * field 18 = projectId。
 */
export function patchTrajectoryMetadataBlob(blobBuf, { projectId, folderUri } = {}) {
  const input = Buffer.isBuffer(blobBuf) ? blobBuf : Buffer.from(blobBuf || []);
  const isOutside = projectId === OUTSIDE_OF_PROJECT;
  let fields = parseProtoFields(input);

  fields = fields.filter((f) => f.field !== 1 && f.field !== 7 && f.field !== 18);

  if (isOutside) {
    insertAfterField(fields, 15, ldString(18, OUTSIDE_OF_PROJECT));
  } else {
    fields.unshift(ldBytes(1, buildWorkspaceSubMessage(folderUri)));
    insertAfterField(fields, 6, ldString(7, folderUri));
    insertAfterField(fields, 15, ldString(18, projectId));
  }

  const out = encodeProtoFields(fields);
  assertRoundtrip(input, out, "trajectory_metadata");
  return out;
}

/**
 * 改写 RawSummary（conversation_summaries.raw_summary / hub proto 的 field 2）。
 * field 9 = WorkspaceSub{1: plainFolderUri, 3: ""}（outside-of-project 时删除），
 * field 17 = embedded TrajectoryMetadata（同步改写）。
 */
export function patchRawSummaryBlob(blobBuf, { projectId, folderUri } = {}) {
  const input = Buffer.isBuffer(blobBuf) ? blobBuf : Buffer.from(blobBuf || []);
  const isOutside = projectId === OUTSIDE_OF_PROJECT;
  const fields = parseProtoFields(input);

  const patchedTrajectory = (() => {
    const emb = fields.find((f) => f.field === 17 && f.wireType === 2);
    return patchTrajectoryMetadataBlob(emb ? emb.value : Buffer.alloc(0), { projectId, folderUri });
  })();

  const outFields = [];
  let inserted9 = false;
  let replaced17 = false;
  for (const f of fields) {
    if (f.field === 9) continue;
    if (f.field === 17 && f.wireType === 2) {
      outFields.push(ldBytes(17, patchedTrajectory));
      replaced17 = true;
      continue;
    }
    outFields.push(f);
    if (!isOutside && !inserted9 && f.field === 7) {
      outFields.push(ldBytes(9, buildWorkspaceSubMessage(folderUri)));
      inserted9 = true;
    }
  }
  if (!isOutside && !inserted9) {
    outFields.push(ldBytes(9, buildWorkspaceSubMessage(folderUri)));
  }
  if (!replaced17) outFields.push(ldBytes(17, patchedTrajectory));

  const out = encodeProtoFields(outFields);
  assertRoundtrip(input, out, "raw_summary");
  return out;
}

/**
 * 改写 agyhub_summaries_proto.pb：顶层 repeated field 1 = MapEntry{1: conversation_id, 2: raw_summary}。
 * updatesMap: Map<conversation_id, Buffer>
 */
export function patchHubSummariesProto(hubPbPath, updatesMap) {
  const updates = updatesMap instanceof Map ? updatesMap : new Map();
  if (!updates.size) return { ok: true, patched: 0, fileExisted: false };
  if (!fs.existsSync(hubPbPath)) return { ok: true, patched: 0, fileExisted: false };

  const input = fs.readFileSync(hubPbPath);
  const top = parseProtoFields(input);
  let patched = 0;
  const outTop = [];
  for (const entry of top) {
    if (entry.field !== 1 || entry.wireType !== 2) {
      outTop.push(entry);
      continue;
    }
    const inner = parseProtoFields(entry.value);
    const cidField = inner.find((f) => f.field === 1 && f.wireType === 2);
    const cid = cidField ? cidField.value.toString("utf8") : "";
    const replacement = updates.get(cid);
    if (!replacement) {
      outTop.push(entry);
      continue;
    }
    const newInner = inner.map((f) => (f.field === 2 && f.wireType === 2 ? ldBytes(2, replacement) : f));
    outTop.push(ldBytes(1, encodeProtoFields(newInner)));
    patched += 1;
  }

  const out = encodeProtoFields(outTop);
  const reEncoded = encodeProtoFields(parseProtoFields(out));
  if (!reEncoded.equals(out)) throw new Error("hub summaries proto 重编码校验失败");

  atomicWriteFileSync(hubPbPath, out);
  return { ok: true, patched, fileExisted: true };
}

// ---------------------------------------------------------------------------
// 文件工具
// ---------------------------------------------------------------------------

function atomicWriteFileSync(dest, data) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, dest);
}

function copyAtomic(src, dest) {
  atomicWriteFileSync(dest, fs.readFileSync(src));
}

function removeSidecars(dbPath) {
  for (const suffix of ["-wal", "-shm"]) {
    const p = dbPath + suffix;
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// 移动 / 备份 / 回滚
// ---------------------------------------------------------------------------

function walIsActive(dbPath) {
  const wal = dbPath + "-wal";
  try {
    return fs.existsSync(wal) && fs.statSync(wal).size > 0;
  } catch {
    return false;
  }
}

function tryCheckpointWal(dbPath) {
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 1500");
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      return !!row && Number(row.busy) === 0;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

async function backupSqlite(srcPath, destPath) {
  const db = new DatabaseSync(srcPath, { readOnly: true });
  try {
    await backup(db, destPath);
  } finally {
    try { db.close(); } catch {}
  }
}

function restoreFromBackupDir(backupDir, antigravityDir, conversationIds) {
  const convDir = conversationsDir(antigravityDir);
  const restored = [];
  for (const cid of conversationIds) {
    const src = path.join(backupDir, `${cid}.db`);
    if (!fs.existsSync(src)) continue;
    copyAtomic(src, path.join(convDir, `${cid}.db`));
    removeSidecars(path.join(convDir, `${cid}.db`));
    restored.push(cid);
  }
  const sumSrc = path.join(backupDir, SUMMARIES_DB_NAME);
  if (fs.existsSync(sumSrc)) {
    copyAtomic(sumSrc, summariesDbPath(antigravityDir));
    removeSidecars(summariesDbPath(antigravityDir));
  }
  const pbSrc = path.join(backupDir, HUB_PROTO_NAME);
  if (fs.existsSync(pbSrc)) copyAtomic(pbSrc, hubProtoPath(antigravityDir));
  return restored;
}

/**
 * 原地跨工作区移动会话。返回 { ok, ... } 或 { ok:false, code, error }。
 */
export async function moveConversationsInPlace({
  conversationIds = [],
  targetProjectId = "",
  targetFolderUri = "",
  antigravityDir = DEFAULT_ANTIGRAVITY_DIR,
  backupRootDir = DEFAULT_BACKUP_ROOT_DIR,
  activeConversationIds = [],
  allowWal = false
} = {}) {
  const ids = [...new Set((Array.isArray(conversationIds) ? conversationIds : [conversationIds])
    .map((x) => String(x || "").trim())
    .filter(Boolean))];

  if (!ids.length) {
    return { ok: false, code: "INVALID_ARGS", error: "未选择任何会话" };
  }
  const badId = ids.find((id) => !isValidConversationId(id));
  if (badId) {
    return { ok: false, code: "INVALID_ARGS", error: `非法的会话 ID: ${badId}` };
  }

  const projectId = String(targetProjectId || "").trim();
  if (!projectId) {
    return { ok: false, code: "INVALID_ARGS", error: "目标工作区不能为空" };
  }
  const folderUri = String(targetFolderUri || "").trim();
  if (projectId !== OUTSIDE_OF_PROJECT && !folderUri) {
    return { ok: false, code: "INVALID_ARGS", error: "目标工作区缺少 folderUri" };
  }

  const activeSet = new Set((Array.isArray(activeConversationIds) ? activeConversationIds : [])
    .map((x) => String(x || "").trim()).filter(Boolean));
  const activeHit = ids.find((id) => activeSet.has(id));
  if (activeHit) {
    return { ok: false, code: "SESSION_ACTIVE", error: `目标会话正在运行中，请等待空闲后再移动: ${activeHit}` };
  }

  const convDir = conversationsDir(antigravityDir);
  const dbPaths = new Map();
  for (const cid of ids) {
    const p = path.join(convDir, `${cid}.db`);
    if (!fs.existsSync(p)) {
      return { ok: false, code: "NOT_FOUND", error: `会话数据库不存在: ${cid}` };
    }
    dbPaths.set(cid, p);
  }
  if (!allowWal) {
    for (const [cid, dbPath] of dbPaths) {
      if (!walIsActive(dbPath)) continue;
      if (tryCheckpointWal(dbPath) && !walIsActive(dbPath)) continue;
      return {
        ok: false,
        code: "SESSION_ACTIVE",
        error: `会话 ${cid} 存在未合并的 WAL（可能仍在运行或正被占用），请切到其他会话或等待几秒后再移动`
      };
    }
  }

  const summariesPath = summariesDbPath(antigravityDir);
  const hubPath = hubProtoPath(antigravityDir);
  const hasSummaries = fs.existsSync(summariesPath);
  const hasHub = fs.existsSync(hubPath);

  // ---- 一致性备份 ----
  const createdAt = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${createdAt.getFullYear()}${pad(createdAt.getMonth() + 1)}${pad(createdAt.getDate())}-${pad(createdAt.getHours())}${pad(createdAt.getMinutes())}${pad(createdAt.getSeconds())}`;
  const backupId = `${stamp}_${crypto.randomBytes(3).toString("hex")}`;
  const backupDir = path.join(backupRootDir, backupId);
  fs.mkdirSync(backupDir, { recursive: true });

  const files = [];
  try {
    for (const cid of ids) {
      const name = `${cid}.db`;
      await backupSqlite(dbPaths.get(cid), path.join(backupDir, name));
      files.push(name);
    }
    if (hasSummaries) {
      await backupSqlite(summariesPath, path.join(backupDir, SUMMARIES_DB_NAME));
      files.push(SUMMARIES_DB_NAME);
    }
    if (hasHub) {
      fs.copyFileSync(hubPath, path.join(backupDir, HUB_PROTO_NAME));
      files.push(HUB_PROTO_NAME);
    }
    fs.writeFileSync(
      path.join(backupDir, "manifest.json"),
      JSON.stringify({
        backupId,
        createdAt: createdAt.toISOString(),
        conversationIds: ids,
        targetProjectId: projectId,
        targetFolderUri: folderUri,
        files
      }, null, 2),
      "utf8"
    );
  } catch (e) {
    return { ok: false, code: "BACKUP_FAILED", error: `备份失败: ${e?.message || e}`, backupDir };
  }

  // ---- 执行改写 ----
  try {
    const summaryUpdates = new Map();

    for (const cid of ids) {
      const db = new DatabaseSync(dbPaths.get(cid));
      try {
        db.exec("PRAGMA busy_timeout = 1500");
        db.exec("BEGIN IMMEDIATE");
        const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
        if (row && row.data) {
          const next = patchTrajectoryMetadataBlob(Buffer.from(row.data), { projectId, folderUri });
          db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(next);
        }
        db.exec("COMMIT");
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch {}
        throw e;
      } finally {
        try { db.close(); } catch {}
      }
    }

    if (hasSummaries) {
      const db = new DatabaseSync(summariesPath);
      try {
        db.exec("PRAGMA busy_timeout = 1500");
        db.exec("BEGIN IMMEDIATE");
        const readStmt = db.prepare("SELECT raw_summary FROM conversation_summaries WHERE conversation_id = ?");
        const updStmt = db.prepare(
          "UPDATE conversation_summaries SET project_id = ?, workspace_uris = ?, raw_summary = ? WHERE conversation_id = ?"
        );
        for (const cid of ids) {
          const row = readStmt.get(cid);
          if (!row) continue;
          const nextRaw = row.raw_summary
            ? patchRawSummaryBlob(Buffer.from(row.raw_summary), { projectId, folderUri })
            : null;
          if (nextRaw) summaryUpdates.set(cid, nextRaw);
          updStmt.run(
            projectId,
            projectId === OUTSIDE_OF_PROJECT ? "" : JSON.stringify([folderUri]),
            nextRaw,
            cid
          );
        }
        db.exec("COMMIT");
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch {}
        throw e;
      } finally {
        try { db.close(); } catch {}
      }
    }

    if (hasHub) patchHubSummariesProto(hubPath, summaryUpdates);
  } catch (e) {
    let rolledBack = true;
    try {
      restoreFromBackupDir(backupDir, antigravityDir, ids);
    } catch {
      rolledBack = false;
    }
    return { ok: false, code: "MOVE_FAILED", error: String(e?.message || e), rolledBack, backupId, backupDir };
  }

  return {
    ok: true,
    movedIds: ids,
    targetProjectId: projectId,
    targetFolderUri: folderUri,
    backupId,
    backupDir,
    requiresRestart: true
  };
}

export function listMoveBackups({ backupRootDir = DEFAULT_BACKUP_ROOT_DIR, limit = 10 } = {}) {
  const out = [];
  if (!fs.existsSync(backupRootDir)) return out;
  let names = [];
  try {
    names = fs.readdirSync(backupRootDir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!BACKUP_ID_RE.test(name)) continue;
    const mp = path.join(backupRootDir, name, "manifest.json");
    if (!fs.existsSync(mp)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(mp, "utf8"));
      if (!j || j.backupId !== name) continue;
      out.push({
        backupId: j.backupId,
        createdAt: j.createdAt || "",
        conversationIds: Array.isArray(j.conversationIds) ? j.conversationIds : [],
        targetProjectId: String(j.targetProjectId || ""),
        targetFolderUri: String(j.targetFolderUri || ""),
        files: Array.isArray(j.files) ? j.files : []
      });
    } catch {
      // ignore broken manifest
    }
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return out.slice(0, Math.max(0, Number(limit) || 0));
}

export function rollbackMoveBackup({ backupId, antigravityDir = DEFAULT_ANTIGRAVITY_DIR, backupRootDir = DEFAULT_BACKUP_ROOT_DIR } = {}) {
  const cleanId = String(backupId || "").trim();
  if (!BACKUP_ID_RE.test(cleanId)) {
    return { ok: false, code: "INVALID_ARGS", error: "非法的备份 ID" };
  }
  const backupDir = path.join(backupRootDir, cleanId);
  const manifestPath = path.join(backupDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, code: "NOT_FOUND", error: "备份不存在或已损坏" };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, code: "NOT_FOUND", error: "备份 manifest 解析失败" };
  }
  const ids = (Array.isArray(manifest.conversationIds) ? manifest.conversationIds : [])
    .filter((id) => isValidConversationId(id));

  try {
    const restoredIds = restoreFromBackupDir(backupDir, antigravityDir, ids);
    return { ok: true, restoredIds, backupId: cleanId, requiresRestart: true };
  } catch (e) {
    return { ok: false, code: "ROLLBACK_FAILED", error: String(e?.message || e), backupId: cleanId };
  }
}
