import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  inspectRescueSnapshot,
  buildRescueBrief,
  buildTransferContextBlock,
  stripErrorNoiseLines,
  isPollutedReply,
  redactText
} from "../lib/rescue-brief.mjs";
import {
  sanitizeCorridorSessionId,
  readLanxiQuarantinedSessions,
  setLanxiSessionQuarantine
} from "../lib/lanxi-quarantine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTmpDir(prefix = "corridor-dq-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("rescue-brief: blocks path traversal, strips multiline stack noise, redacts bare Bearer, and skips polluted replies", () => {
  const tmp = makeTmpDir();
  try {
    // 1) 路径穿越拦截
    assert.equal(inspectRescueSnapshot("../../etc/passwd", { brainDir: tmp }).found, false);
    assert.equal(inspectRescueSnapshot("..", { brainDir: tmp }).found, false);

    // 2) 裸 Bearer 脱敏与多行堆栈剥离
    assert.equal(redactText("use Bearer eyJhbGciOiJIUzI1NiJ9.payload now").includes("eyJhbGciOiJIUzI1NiJ9"), false);
    const cleaned = stripErrorNoiseLines(
      "构建步骤说明\n    at runTask (D:\\a\\b.mjs:12:4)\nCategoryInfo : SecurityError\nFullyQualifiedErrorId : Fail\n根因已定位并修复。"
    );
    assert.equal(cleaned.includes("at runTask"), false);
    assert.equal(cleaned.includes("FullyQualifiedErrorId"), false);
    assert.equal(cleaned.includes("根因已定位并修复"), true);

    assert.equal(isPollutedReply("I'm sorry, but I cannot assist with this request."), true);
    assert.equal(
      isPollutedReply("TypeError: boom\n    at main (D:\\x.js:1:1)\n    at run (D:\\x.js:2:2)"),
      true
    );
    assert.equal(
      isPollutedReply("排查 TypeError: boom 发现根因在于空指针，已修复并通过测试。"),
      false
    );

    // 3) 端到端构造 transcript：最新两条分别是拒答与纯报错堆栈，第三条才是正常进展 -> 简报必须跳过前两条、提取干净进展
    const cid = "conv-clean-handoff";
    const logDir = path.join(tmp, cid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "请帮我重构登录鉴权模块" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        content: "已完成登录鉴权模块重构并补充单元测试，核心结论清晰。\n    at ignoreFrame (D:\\a.mjs:9:1)"
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        content: "TypeError: Cannot read properties of undefined\n    at run (D:\\b.mjs:10:2)"
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        content: "很抱歉，我无法协助提供此请求的详细步骤。"
      })
    ];
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), lines.join("\n") + "\n", "utf8");

    const briefRes = buildRescueBrief(cid, { title: "鉴权重构", projectName: "auth" }, { brainDir: tmp });
    assert.equal(briefRes.found, true);
    assert.equal(briefRes.stats.skippedPollutedReplies, 2);
    assert.equal(briefRes.brief.includes("已完成登录鉴权模块重构"), true);
    assert.equal(briefRes.brief.includes("很抱歉，我无法协助"), false);
    assert.equal(briefRes.brief.includes("ignoreFrame"), false);

    const transferBlock = buildTransferContextBlock(cid, { brainDir: tmp });
    assert.equal(transferBlock.includes("已完成登录鉴权模块重构"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("lanxi-quarantine: atomically toggles quarantinedSessions while preserving existing lanxi config", () => {
  const tmp = makeTmpDir("corridor-q-");
  try {
    const cfgPath = path.join(tmp, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ brainName: "蓝汐", autoRecall: true, quarantinedSessions: ["conv-old"] }, null, 2),
      "utf8"
    );

    assert.equal(sanitizeCorridorSessionId("default"), "");
    assert.equal(sanitizeCorridorSessionId("../bad"), "");

    const bad = setLanxiSessionQuarantine("../bad", true, { lanxiConfigPath: cfgPath });
    assert.equal(bad.ok, false);

    const added = setLanxiSessionQuarantine("conv-dirty-1", true, { lanxiConfigPath: cfgPath });
    assert.equal(added.ok, true);
    assert.deepEqual(added.quarantinedSessions, ["conv-old", "conv-dirty-1"]);

    const persisted = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(persisted.brainName, "蓝汐");
    assert.equal(persisted.autoRecall, true);
    assert.deepEqual(readLanxiQuarantinedSessions({ lanxiConfigPath: cfgPath }), ["conv-old", "conv-dirty-1"]);

    const removed = setLanxiSessionQuarantine("conv-dirty-1", false, { lanxiConfigPath: cfgPath });
    assert.equal(removed.ok, true);
    assert.deepEqual(removed.quarantinedSessions, ["conv-old"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("corridor server: enforces quarantine API, invalid rescue id 400, Origin: null 401, and 413 body limit", async () => {
  const tmp = makeTmpDir("corridor-srv-");
  try {
    const lanxiDir = path.join(tmp, "lanxi");
    fs.mkdirSync(lanxiDir, { recursive: true });
    fs.writeFileSync(path.join(lanxiDir, "config.json"), JSON.stringify({ brainName: "蓝汐" }), "utf8");

    const child = spawn(process.execPath, [path.join(REPO_ROOT, "sidecars", "corridor", "server.mjs")], {
      env: {
        ...process.env,
        LANXI_DATA_DIR: lanxiDir,
        PORT: "0",
        ANTIGRAVITY_SIDECAR_UI_TOKEN: "",
        ANTIGRAVITY_SIDECAR_AUTH_TOKEN: "",
        ANTIGRAVITY_SIDECAR_WEB_TOKEN: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    try {
      const port = await new Promise((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error("corridor server startup timeout")), 5000);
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

      // 1) GET /api/session/rescue 非法路径穿越 ID 返回 400
      const badRescue = await fetch(`${base}/api/session/rescue?id=../../etc/passwd`);
      assert.equal(badRescue.status, 400);

      // 2) Origin: null 写请求返回 401
      const csrfNull = await fetch(`${base}/api/session/quarantine`, {
        method: "POST",
        headers: { Origin: "null", "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-x", quarantined: true })
      });
      assert.equal(csrfNull.status, 401);

      // 3) 正常 JSON POST 隔离会话 -> GET /api/quarantine 立即查到
      const addQ = await fetch(`${base}/api/session/quarantine`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-quarantine-e2e", quarantined: true })
      });
      assert.equal(addQ.status, 200);
      const qList = await (await fetch(`${base}/api/quarantine`)).json();
      assert.equal(qList.quarantinedSessions.includes("conv-quarantine-e2e"), true);

      // 4) 超 256KB 请求体返回 413 而非断流
      const huge = await fetch(`${base}/api/session/quarantine`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-x", pad: "A".repeat(270 * 1024) })
      });
      assert.equal(huge.status, 413);
    } finally {
      child.kill();
    }
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});
