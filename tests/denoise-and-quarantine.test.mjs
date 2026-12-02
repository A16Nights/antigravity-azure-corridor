import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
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
import { redactSecretsUnified } from "../lib/redact.mjs";
import { parseTranscriptMessages } from "../lib/exporter.mjs";
import { detectRecentActiveOfficialModel } from "../lib/conversation-api.mjs";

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
        content: {
          parts: [
            { text: "TypeError: Cannot read properties of undefined\n    at run (D:\\b.mjs:10:2)\n" + "x".repeat(300) }
          ]
        }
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
        CORRIDOR_BRAIN_DIR: path.join(tmp, "brain"),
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

      // 5) Origin: null 读接口（无 token 模式）返回 401
      const csrfGetState = await fetch(`${base}/api/state`, { headers: { Origin: "null" } });
      assert.equal(csrfGetState.status, 401);
      const csrfGetExport = await fetch(`${base}/api/session/export?id=conv-exp-1`, { headers: { Origin: "null" } });
      assert.equal(csrfGetExport.status, 401);

      // 6) GET /api/session/export 端到端：支持 PLANNER_RESPONSE + 裸 Bearer/api_key 脱敏，非法 ID/default 返回 400
      const expCid = "conv-exp-1";
      const expDir = path.join(tmp, "brain", expCid, ".system_generated", "logs");
      fs.mkdirSync(expDir, { recursive: true });
      fs.writeFileSync(
        path.join(expDir, "transcript.jsonl"),
        [
          JSON.stringify({ type: "USER_INPUT", content: "请导出这条会话并脱敏 api_key=my_super_secret_12345" }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            content: { parts: [{ text: "真实助手回复内容，附带 Bearer token_secret_abcdef123456 测试。" }] }
          })
        ].join("\n") + "\n",
        "utf8"
      );
      const expOk = await fetch(`${base}/api/session/export?id=${expCid}&format=md`);
      assert.equal(expOk.status, 200);
      const expMd = await expOk.text();
      assert.equal(expMd.includes("真实助手回复内容"), true, "export must include PLANNER_RESPONSE assistant content");
      assert.equal(expMd.includes("my_super_secret_12345"), false, "api_key must be redacted");
      assert.equal(expMd.includes("token_secret_abcdef123456"), false, "bare Bearer token must be redacted");

      const expBadDefault = await fetch(`${base}/api/session/export?id=default`);
      assert.equal(expBadDefault.status, 400);
      const expBadTrav = await fetch(`${base}/api/session/export?id=../x`);
      assert.equal(expBadTrav.status, 400);
    } finally {
      child.kill();
    }

    // 7) 前端清空标签回归断言：index.html 不再包含 if (tags.length > 0) patch.tags = tags
    const html = fs.readFileSync(path.join(REPO_ROOT, "sidecars", "corridor", "index.html"), "utf8");
    assert.equal(html.includes("if (tags.length > 0) patch.tags = tags"), false);

    // 8) MCP corridor_get_rescue_brief 脏 ID 拦截返回 JSON-RPC error
    const mcpInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "corridor_get_rescue_brief", arguments: { conversationId: "../../etc/passwd" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "corridor_get_rescue_brief", arguments: { conversationId: "default" } } })
    ].join("\n") + "\n";
    const mcpRes = spawnSync(process.execPath, [path.join(REPO_ROOT, "mcp-server.mjs")], {
      input: mcpInput,
      encoding: "utf8",
      timeout: 10000
    });
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    const rpcLines = mcpRes.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(rpcLines[0].error, "path traversal id must return JSON-RPC error");
    assert.ok(rpcLines[1].error, "default id must return JSON-RPC error");
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});

test("redact: bare Bearer with Base64 trailing = / + leaves no residue", () => {
  assert.equal(
    redactSecretsUnified("Bearer dG9rZW5fMTIzNDU2Nzg== next"),
    "Bearer [REDACTED] next"
  );
  assert.equal(
    redactSecretsUnified("Bearer abcdef123456/+/="),
    "Bearer [REDACTED]"
  );
});

test("exporter: PLANNER_RESPONSE with empty content and tool_calls exports and redacts when includeTools is true", () => {
  const tmp = makeTmpDir("corridor-exp-tools-");
  try {
    const tp = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(
      tp,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          content: "",
          tool_calls: [
            {
              name: "run_command",
              args: { cmd: "curl -H 'Bearer dG9rZW5fMTIzNDU2Nzg==' https://example.com", api_key: "secret_token_987654321" }
            }
          ]
        })
      ].join("\n") + "\n",
      "utf8"
    );

    const withoutTools = parseTranscriptMessages(tp, { includeTools: false, redact: true });
    assert.equal(withoutTools.length, 0);

    const withTools = parseTranscriptMessages(tp, { includeTools: true, redact: true });
    assert.equal(withTools.length, 1);
    assert.equal(withTools[0].role, "Tool (run_command)");
    assert.equal(withTools[0].text.includes("dG9rZW5fMTIzNDU2Nzg"), false);
    assert.equal(withTools[0].text.includes("=="), false);
    assert.equal(withTools[0].text.includes("secret_token_987654321"), false);
    assert.equal(withTools[0].text.includes("[REDACTED]"), true);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});

test("conversation-api: detectRecentActiveOfficialModel reads CORRIDOR_BRAIN_DIR without ReferenceError", () => {
  const tmp = makeTmpDir("corridor-model-");
  const prevBrainDir = process.env.CORRIDOR_BRAIN_DIR;
  try {
    const logsDir = path.join(tmp, "conv-active-1", ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-3-pro", content: "ok" }) + "\n",
      "utf8"
    );
    process.env.CORRIDOR_BRAIN_DIR = tmp;
    assert.equal(detectRecentActiveOfficialModel(), "gemini-3-pro");
  } finally {
    if (prevBrainDir === undefined) {
      delete process.env.CORRIDOR_BRAIN_DIR;
    } else {
      process.env.CORRIDOR_BRAIN_DIR = prevBrainDir;
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});
