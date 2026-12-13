import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  parseProtoFields,
  moveConversationsInPlace,
  listMoveBackups,
  rollbackMoveBackup
} from "../lib/workspace-mover.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTmpDir(prefix = "corridor-mover-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 独立 Protobuf wire-format 编码工具（测试侧自实现，不复用被测模块的编码器）
// ---------------------------------------------------------------------------

function encodeVarint(value) {
  let v = BigInt(value);
  const out = [];
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function tag(field, wireType) {
  return encodeVarint((field << 3) | wireType);
}

function varintField(field, value) {
  return Buffer.concat([tag(field, 0), encodeVarint(value)]);
}

function ldField(field, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  return Buffer.concat([tag(field, 2), encodeVarint(buf.length), buf]);
}

function fixed32Field(field, num) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(num >>> 0);
  return Buffer.concat([tag(field, 5), b]);
}

function getLd(fields, field) {
  const f = fields.find((x) => x.field === field && x.wireType === 2);
  return f ? f.value : null;
}

function ldStringOf(fields, field) {
  const v = getLd(fields, field);
  return v ? v.toString("utf8") : null;
}

// ---------------------------------------------------------------------------
// 模拟数据构造
// ---------------------------------------------------------------------------

const PROJECT_ID = "e13d68ba-2ad8-4e7f-9df5-4a06f977d183";
const FOLDER_URI = "file:///d%3A/Gemini%20Work/%E6%88%98%E5%9C%B0%E7%9B%B8%E5%85%B3";
const PLAIN_URI = "file:///d:/Gemini%20Work/%E6%88%98%E5%9C%B0%E7%9B%B8%E5%85%B3";
const UNKNOWN_15_VALUE = 0x1badb002n;
const UNKNOWN_25_VALUE = 0x11223344;

/** 构造原始（outside-of-project 状态）TrajectoryMetadata blob，含未知字段 15/25。 */
function buildOriginalTrajectory() {
  return Buffer.concat([
    varintField(2, 7),
    ldField(3, "原始标题"),
    ldField(6, "file:///c%3A/old/ws"),
    varintField(15, UNKNOWN_15_VALUE),
    ldField(18, "outside-of-project"),
    fixed32Field(25, UNKNOWN_25_VALUE)
  ]);
}

/** 构造原始 RawSummary（outside-of-project 状态，无 field 9）。 */
function buildOriginalRawSummary(trajectory) {
  return Buffer.concat([
    varintField(3, 99),
    ldField(7, "file:///c%3A/old/ws"),
    ldField(17, trajectory)
  ]);
}

/** 构造 agyhub_summaries_proto.pb：两条 MapEntry{1: cid, 2: raw_summary}。 */
function buildHubProto(entries) {
  return Buffer.concat(entries.map(([cid, raw]) =>
    ldField(1, Buffer.concat([ldField(1, cid), ldField(2, raw)]))
  ));
}

function makeConversationDb(dbPath, blob) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(blob);
  db.close();
}

function makeSummariesDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, workspace_uris TEXT, raw_summary BLOB)");
  const stmt = db.prepare("INSERT INTO conversation_summaries (conversation_id, project_id, workspace_uris, raw_summary) VALUES (?, ?, ?, ?)");
  for (const r of rows) stmt.run(r.cid, "outside-of-project", "", r.raw);
  db.close();
}

function readTrajectoryBlob(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Buffer.from(db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get().data);
  } finally {
    db.close();
  }
}

function readSummaryRow(dbPath, cid) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT project_id, workspace_uris, raw_summary FROM conversation_summaries WHERE conversation_id = ?").get(cid);
    return {
      projectId: row.project_id,
      workspaceUris: row.workspace_uris,
      raw: Buffer.from(row.raw_summary)
    };
  } finally {
    db.close();
  }
}

/** 断言一段 bytes 是“已移动到目标工作区”的 TrajectoryMetadata。 */
function assertMovedTrajectory(buf, label) {
  const fields = parseProtoFields(buf);
  assert.equal(ldStringOf(fields, 18), PROJECT_ID, `${label} field 18`);
  assert.equal(ldStringOf(fields, 7), FOLDER_URI, `${label} field 7 (冒号保持 %3A)`);
  const ws = parseProtoFields(getLd(fields, 1));
  assert.equal(ldStringOf(ws, 1), PLAIN_URI, `${label} field 1.1 (盘符冒号不转义)`);
  assert.equal(ldStringOf(ws, 3), "", `${label} field 1.3`);
  // 未知字段必须原样保留
  const f15 = fields.find((f) => f.field === 15);
  assert.ok(f15, `${label} 未知 field 15 保留`);
  assert.equal(f15.wireType, 0);
  assert.equal(f15.value, UNKNOWN_15_VALUE, `${label} 未知 field 15 字节无损`);
  const f25 = fields.find((f) => f.field === 25);
  assert.ok(f25, `${label} 未知 field 25 保留`);
  assert.equal(f25.wireType, 5);
  assert.equal(f25.value, UNKNOWN_25_VALUE);
}

/** 断言一段 bytes 是“已移动到目标工作区”的 RawSummary。 */
function assertMovedRawSummary(buf, label) {
  const fields = parseProtoFields(buf);
  const ws = parseProtoFields(getLd(fields, 9));
  assert.equal(ldStringOf(ws, 1), PLAIN_URI, `${label} field 9.1`);
  assert.equal(ldStringOf(ws, 3), "", `${label} field 9.3`);
  assertMovedTrajectory(getLd(fields, 17), `${label} field 17`);
}

// ---------------------------------------------------------------------------
// 0. Protobuf 解析健壮性回归
// ---------------------------------------------------------------------------

test("workspace-mover: malformed varint over 10 bytes is rejected", () => {
  // 连续 11 个 0x80 字节 = varint 长度超过 10 字节上限（64 位），必须抛出明确错误
  const malformed = Buffer.alloc(11, 0x80);
  assert.throws(
    () => parseProtoFields(Buffer.concat([Buffer.from([0x08]), malformed])),
    /Malformed protobuf varint/
  );
  // 恰好 10 字节的合法边界（最高字节最高位为 0）不应误报
  const okTail = Buffer.alloc(9, 0x80);
  const tenByte = Buffer.concat([Buffer.from([0x08]), okTail, Buffer.from([0x01])]);
  assert.doesNotThrow(() => parseProtoFields(tenByte));
});

// ---------------------------------------------------------------------------
// 1+2. 原地移动到中文路径工作区，再移回未分类
// ---------------------------------------------------------------------------

test("workspace-mover: in-place move to Chinese-path workspace and back to outside-of-project", async () => {
  const tmp = makeTmpDir();
  try {
    const agDir = path.join(tmp, "antigravity");
    const backupRoot = path.join(tmp, "backups");
    const cid = "conv-move-main-0001";
    const otherCid = "conv-move-other-01";
    const origTrajectory = buildOriginalTrajectory();
    const origRaw = buildOriginalRawSummary(origTrajectory);
    const otherRaw = buildOriginalRawSummary(buildOriginalTrajectory());

    makeConversationDb(path.join(agDir, "conversations", `${cid}.db`), origTrajectory);
    makeSummariesDb(path.join(agDir, "conversation_summaries.db"), [
      { cid, raw: origRaw },
      { cid: otherCid, raw: otherRaw }
    ]);
    const hubPath = path.join(agDir, "agyhub_summaries_proto.pb");
    const origHub = buildHubProto([[otherCid, otherRaw], [cid, origRaw]]);
    fs.writeFileSync(hubPath, origHub);

    // ---- 1) 未分类 -> 中文路径工作区 ----
    const res1 = await moveConversationsInPlace({
      conversationIds: [cid],
      targetProjectId: PROJECT_ID,
      targetFolderUri: FOLDER_URI,
      antigravityDir: agDir,
      backupRootDir: backupRoot
    });
    assert.equal(res1.ok, true, JSON.stringify(res1));
    assert.equal(res1.requiresRestart, true);
    assert.ok(res1.backupId, "backupId 存在");
    assert.deepEqual(res1.movedIds, [cid]);

    const backupDir = path.join(backupRoot, res1.backupId);
    assert.ok(fs.existsSync(path.join(backupDir, "manifest.json")), "manifest.json 存在");
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8"));
    assert.equal(manifest.backupId, res1.backupId);
    assert.deepEqual(manifest.conversationIds, [cid]);
    assert.equal(manifest.targetProjectId, PROJECT_ID);
    assert.equal(manifest.files.length, 3, "3 份备份文件");
    for (const name of [`${cid}.db`, "conversation_summaries.db", "agyhub_summaries_proto.pb"]) {
      assert.ok(fs.existsSync(path.join(backupDir, name)), `备份文件存在: ${name}`);
    }

    // 重新读取并解码 3 处文件
    assertMovedTrajectory(readTrajectoryBlob(path.join(agDir, "conversations", `${cid}.db`)), "trajectory");

    const sumRow = readSummaryRow(path.join(agDir, "conversation_summaries.db"), cid);
    assert.equal(sumRow.projectId, PROJECT_ID, "project_id");
    assert.equal(sumRow.workspaceUris, JSON.stringify([FOLDER_URI]), "workspace_uris");
    assertMovedRawSummary(sumRow.raw, "raw_summary");

    const hubAfter = fs.readFileSync(hubPath);
    const top = parseProtoFields(hubAfter);
    const entries = new Map();
    for (const e of top) {
      assert.equal(e.field, 1);
      const inner = parseProtoFields(e.value);
      entries.set(ldStringOf(inner, 1), inner);
    }
    assert.equal(entries.size, 2, "hub 仍是 2 条 MapEntry");
    const targetInner = entries.get(cid);
    assert.ok(targetInner, "目标条目存在");
    assertMovedRawSummary(getLd(targetInner, 2), "hub target raw_summary");
    assert.equal(ldStringOf(getLd(targetInner, 2) ? targetInner : [], 1), cid, "MapEntry key 保留");
    // 无关会话条目字节丝毫未动
    const otherEntry = top.find((e) => ldStringOf(parseProtoFields(e.value), 1) === otherCid);
    const origOtherEntry = parseProtoFields(origHub).find((e) => ldStringOf(parseProtoFields(e.value), 1) === otherCid);
    assert.ok(otherEntry && origOtherEntry);
    assert.equal(otherEntry.value.equals(origOtherEntry.value), true, "无关会话条目字节原样保留");

    // ---- 2) 移回未分类 ----
    const res2 = await moveConversationsInPlace({
      conversationIds: [cid],
      targetProjectId: "outside-of-project",
      antigravityDir: agDir,
      backupRootDir: backupRoot
    });
    assert.equal(res2.ok, true, JSON.stringify(res2));

    const backTraj = parseProtoFields(readTrajectoryBlob(path.join(agDir, "conversations", `${cid}.db`)));
    assert.equal(ldStringOf(backTraj, 18), "outside-of-project", "field 18");
    assert.equal(getLd(backTraj, 1), null, "field 1 已清除");
    assert.equal(getLd(backTraj, 7), null, "field 7 已清除");
    const f15 = backTraj.find((f) => f.field === 15);
    assert.equal(f15 && f15.value, UNKNOWN_15_VALUE, "移回后未知 field 15 仍无损");

    const backRow = readSummaryRow(path.join(agDir, "conversation_summaries.db"), cid);
    assert.equal(backRow.projectId, "outside-of-project");
    assert.equal(backRow.workspaceUris, "", "workspace_uris 清空");
    const backRaw = parseProtoFields(backRow.raw);
    assert.equal(getLd(backRaw, 9), null, "raw_summary field 9 已清除");
    const emb = parseProtoFields(getLd(backRaw, 17));
    assert.equal(ldStringOf(emb, 18), "outside-of-project", "field 17 内 field 18");
    assert.equal(getLd(emb, 1), null);
    assert.equal(getLd(emb, 7), null);

    const hubBack = parseProtoFields(fs.readFileSync(hubPath));
    const backEntry = hubBack.find((e) => ldStringOf(parseProtoFields(e.value), 1) === cid);
    const backInner = parseProtoFields(backEntry.value);
    assert.equal(getLd(backInner, 2) ? getLd(parseProtoFields(getLd(backInner, 2)), 9) : "missing", null, "hub raw_summary field 9 已清除");
    assert.equal(
      ldStringOf(parseProtoFields(getLd(parseProtoFields(getLd(backInner, 2)), 17)), 18),
      "outside-of-project",
      "hub raw_summary field 17 内 field 18"
    );

    // ---- 4) 一键回滚：备份列表 + 回滚到移动前（outside-of-project 初始字节） ----
    const list = listMoveBackups({ backupRootDir: backupRoot });
    assert.ok(Array.isArray(list) && list.length >= 2, "至少有 2 条备份记录");
    const first = list.find((b) => b.backupId === res1.backupId);
    assert.ok(first, "备份列表包含首次移动记录");
    assert.deepEqual(first.conversationIds, [cid]);
    assert.equal(first.targetProjectId, PROJECT_ID);

    const rb = rollbackMoveBackup({ backupId: res1.backupId, antigravityDir: agDir, backupRootDir: backupRoot });
    assert.equal(rb.ok, true, JSON.stringify(rb));
    assert.equal(rb.requiresRestart, true);
    assert.deepEqual(rb.restoredIds, [cid]);

    assert.equal(readTrajectoryBlob(path.join(agDir, "conversations", `${cid}.db`)).equals(origTrajectory), true, "回滚后 trajectory 恢复初始字节");
    const restoredRow = readSummaryRow(path.join(agDir, "conversation_summaries.db"), cid);
    assert.equal(restoredRow.projectId, "outside-of-project");
    assert.equal(restoredRow.workspaceUris, "");
    assert.equal(restoredRow.raw.equals(origRaw), true, "回滚后 raw_summary 恢复初始字节");
    assert.equal(fs.readFileSync(hubPath).equals(origHub), true, "回滚后 agyhub_summaries_proto.pb 恢复初始字节");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. 批量移动与安全拦截
// ---------------------------------------------------------------------------

test("workspace-mover: checkpoint idle WAL and preserve committed data", async () => {
  const tmp = makeTmpDir();
  try {
    const cid = "conv-wal-idle";
    const dbPath = path.join(tmp, "conversations", `${cid}.db`);
    const source = path.join(tmp, "source.db");
    makeConversationDb(source, Buffer.alloc(0));
    fs.mkdirSync(path.dirname(dbPath));
    const db = new DatabaseSync(source);
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.prepare("UPDATE trajectory_metadata_blob SET data = ?").run(buildOriginalTrajectory());
      // 最后一个连接关闭时 SQLite 会清理 WAL，先保存提交后静止的主库和 WAL 快照。
      for (const suffix of ["", "-wal"]) fs.copyFileSync(source + suffix, dbPath + suffix);
    } finally {
      db.close();
    }
    assert.ok(fs.statSync(dbPath + "-wal").size > 0);
    const res = await moveConversationsInPlace({
      conversationIds: [cid], targetProjectId: PROJECT_ID, targetFolderUri: FOLDER_URI,
      antigravityDir: tmp, backupRootDir: path.join(tmp, "backups")
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assertMovedTrajectory(readTrajectoryBlob(dbPath), "idle WAL");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("workspace-mover: uncommitted WAL writer blocks move before backup", async () => {
  const tmp = makeTmpDir();
  try {
    const cid = "conv-wal-busy";
    const dbPath = path.join(tmp, "conversations", `${cid}.db`);
    const backupRootDir = path.join(tmp, "backups");
    makeConversationDb(dbPath, buildOriginalTrajectory());
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA user_version = 1; BEGIN IMMEDIATE; DELETE FROM trajectory_metadata_blob");
      assert.ok(fs.statSync(dbPath + "-wal").size > 0);
      const res = await moveConversationsInPlace({
        conversationIds: [cid], targetProjectId: PROJECT_ID, targetFolderUri: FOLDER_URI,
        antigravityDir: tmp, backupRootDir
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, "SESSION_ACTIVE");
      assert.match(res.error, /未合并的 WAL/);
      assert.equal(fs.existsSync(backupRootDir), false);
    } finally {
      db.close();
    }
    assert.deepEqual(readTrajectoryBlob(dbPath), buildOriginalTrajectory());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("workspace-mover: batch move, SESSION_ACTIVE interception and path traversal rejection", async () => {
  const tmp = makeTmpDir("corridor-mover-batch-");
  try {
    const agDir = path.join(tmp, "antigravity");
    const backupRoot = path.join(tmp, "backups");
    const cidA = "conv-move-batch-0a";
    const cidB = "conv-move-batch-0b";
    const raws = new Map();
    for (const cid of [cidA, cidB]) {
      const raw = buildOriginalRawSummary(buildOriginalTrajectory());
      raws.set(cid, raw);
      makeConversationDb(path.join(agDir, "conversations", `${cid}.db`), buildOriginalTrajectory());
    }
    makeSummariesDb(path.join(agDir, "conversation_summaries.db"), [...raws].map(([cid, raw]) => ({ cid, raw })));

    // 批量移动 2 条会话均成功
    const batch = await moveConversationsInPlace({
      conversationIds: [cidA, cidB],
      targetProjectId: PROJECT_ID,
      targetFolderUri: FOLDER_URI,
      antigravityDir: agDir,
      backupRootDir: backupRoot
    });
    assert.equal(batch.ok, true, JSON.stringify(batch));
    assert.deepEqual(batch.movedIds.sort(), [cidA, cidB].sort());
    for (const cid of [cidA, cidB]) {
      const traj = readTrajectoryBlob(path.join(agDir, "conversations", `${cid}.db`));
      assert.equal(ldStringOf(parseProtoFields(traj), 18), PROJECT_ID, `${cid} 已移动`);
    }

    // activeConversationIds 命中 -> SESSION_ACTIVE 且不改动文件
    const beforeA = readTrajectoryBlob(path.join(agDir, "conversations", `${cidA}.db`));
    const active = await moveConversationsInPlace({
      conversationIds: [cidA],
      targetProjectId: "outside-of-project",
      antigravityDir: agDir,
      backupRootDir: backupRoot,
      activeConversationIds: [cidA]
    });
    assert.equal(active.ok, false);
    assert.equal(active.code, "SESSION_ACTIVE");
    assert.equal(readTrajectoryBlob(path.join(agDir, "conversations", `${cidA}.db`)).equals(beforeA), true, "拦截后文件未改动");

    // 路径穿越拦截
    const trav1 = await moveConversationsInPlace({
      conversationIds: ["../evil"],
      targetProjectId: PROJECT_ID,
      targetFolderUri: FOLDER_URI,
      antigravityDir: agDir,
      backupRootDir: backupRoot
    });
    assert.equal(trav1.ok, false);
    assert.equal(trav1.code, "INVALID_ARGS");

    const trav2 = rollbackMoveBackup({ backupId: "../evil", antigravityDir: agDir, backupRootDir: backupRoot });
    assert.equal(trav2.ok, false);
    assert.equal(trav2.code, "INVALID_ARGS");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. HTTP 路由回归
// ---------------------------------------------------------------------------

test("corridor server: move-workspace / move-backups / move-rollback auth and validation", async () => {
  const tmp = makeTmpDir("corridor-mover-srv-");
  const token = crypto.randomBytes(12).toString("hex");
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "sidecars", "corridor", "server.mjs")], {
    env: {
      ...process.env,
      LANXI_DATA_DIR: path.join(tmp, "lanxi"),
      CORRIDOR_BRAIN_DIR: path.join(tmp, "brain"),
      PORT: "0",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "",
      ANTIGRAVITY_SIDECAR_AUTH_TOKEN: token,
      ANTIGRAVITY_SIDECAR_WEB_TOKEN: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error("corridor server startup timeout")), 8000);
      child.stdout.on("data", (d) => {
        out += d.toString("utf8");
        const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`corridor exited early with ${code}`));
      });
    });
    const base = `http://127.0.0.1:${port}`;

    // 无有效鉴权 -> 401
    const noAuthMove = await fetch(`${base}/api/session/move-workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ["conv-x"], targetProjectId: "outside-of-project" })
    });
    assert.equal(noAuthMove.status, 401);

    const noAuthList = await fetch(`${base}/api/session/move-backups`);
    assert.equal(noAuthList.status, 401);

    const noAuthRollback = await fetch(`${base}/api/session/move-rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backupId: "../evil" })
    });
    assert.equal(noAuthRollback.status, 401);

    // 鉴权头错误同样 401
    const badToken = await fetch(`${base}/api/session/move-backups`, {
      headers: { "x-codeium-sidecar-token": "wrong-token" }
    });
    assert.equal(badToken.status, 401);

    // 非法 backupId：备份 ID 格式非法时必须被拒绝（400 + ok:false + INVALID_ARGS，不触碰磁盘）
    const badBackup = await fetch(`${base}/api/session/move-rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-codeium-sidecar-token": token },
      body: JSON.stringify({ backupId: "../evil" })
    });
    assert.equal(badBackup.status, 400);
    const badBackupJson = await badBackup.json();
    assert.equal(badBackupJson.ok, false);
    assert.equal(badBackupJson.code, "INVALID_ARGS");

    // 非法 JSON body -> 400
    const badJson = await fetch(`${base}/api/session/move-rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-codeium-sidecar-token": token },
      body: "{invalid-json"
    });
    assert.equal(badJson.status, 400);

    // 有效鉴权下 GET move-backups 正常返回
    const okList = await fetch(`${base}/api/session/move-backups`, {
      headers: { "x-codeium-sidecar-token": token }
    });
    assert.equal(okList.status, 200);
    const okListJson = await okList.json();
    assert.equal(okListJson.ok, true);
    assert.ok(Array.isArray(okListJson.backups));
  } finally {
    child.kill();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});
