// 苍蓝回廊 · 完整会话脱敏导出器（Wave 2 P1 · 借鉴 SpecStory / opencode-export）
import fs from "node:fs";
import { redactSecretsUnified } from "./redact.mjs";

const MAX_EXPORT_BYTES = 10 * 1024 * 1024;

export function redactSecretsExtended(text) {
  return redactSecretsUnified(text);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function extractBodyText(body) {
  if (typeof body === "string") return body;
  if (body && typeof body === "object") {
    if (typeof body.text === "string") return body.text;
    if (Array.isArray(body.parts)) {
      return body.parts
        .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join("\n");
    }
    try {
      return JSON.stringify(body, null, 2);
    } catch {
      return "";
    }
  }
  return "";
}

function readTranscriptTail(transcriptPath, maxBytes = MAX_EXPORT_BYTES) {
  const stat = fs.statSync(transcriptPath);
  if (stat.size <= maxBytes) {
    return { raw: fs.readFileSync(transcriptPath, "utf8"), truncated: false };
  }
  const fd = fs.openSync(transcriptPath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const len = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    return { raw: buf.subarray(0, len).toString("utf8"), truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

function formatToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || !toolCalls.length) return [];
  return toolCalls.map((tc) => {
    const name = tc?.name || tc?.function?.name || "tool";
    const args = tc?.args ?? tc?.arguments ?? tc?.function?.arguments;
    let argText = "";
    if (typeof args === "string") {
      argText = args;
    } else if (args && typeof args === "object") {
      try {
        argText = JSON.stringify(args);
      } catch {
        argText = String(args);
      }
    }
    return { role: `Tool (${name})`, text: argText || `(called ${name})` };
  });
}

export function parseTranscriptMessages(transcriptPath, { includeTools = false, redact = true } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  const { raw, truncated } = readTranscriptTail(transcriptPath);
  const lines = raw.split(/\r?\n/);
  const startIdx = truncated ? 1 : 0;
  const messages = [];
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const type = String(rec?.type || "").toUpperCase();
    const body = rec.content ?? rec.text ?? rec.message ?? "";
    const text = extractBodyText(body);
    const hasToolCalls = includeTools && Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0;
    if (!text.trim() && !hasToolCalls) continue;
    if (type === "USER_INPUT" || rec.role === "user") {
      if (text.trim()) {
        messages.push({ role: "User", text: redact ? redactSecretsExtended(text) : text });
      }
    } else if (
      type === "PLANNER_RESPONSE" ||
      type === "ASSISTANT_RESPONSE" ||
      type === "MODEL_RESPONSE" ||
      rec.role === "assistant"
    ) {
      if (text.trim()) {
        messages.push({ role: "Assistant", text: redact ? redactSecretsExtended(text) : text });
      }
      if (hasToolCalls) {
        for (const tc of formatToolCalls(rec.tool_calls)) {
          messages.push({ role: tc.role, text: redact ? redactSecretsExtended(tc.text) : tc.text });
        }
      }
    } else if (includeTools && (type.includes("TOOL") || rec.toolName)) {
      if (text.trim()) {
        messages.push({ role: `Tool (${rec.toolName || type})`, text: redact ? redactSecretsExtended(text) : text });
      }
    }
  }
  return messages;
}

export function exportConversationTranscript(transcriptPath, { format = "md", title = "Antigravity 会话导出", includeTools = false, redact = true } = {}) {
  const messages = parseTranscriptMessages(transcriptPath, { includeTools, redact });
  const safeTitle = redact ? redactSecretsExtended(title) : String(title || "Antigravity 会话导出");
  const exportedAt = new Date().toISOString();

  if (format === "html") {
    const blocks = messages
      .map((m) => `<section class="msg"><h3>${escapeHtml(m.role)}</h3><pre>${escapeHtml(m.text)}</pre></section>`)
      .join("\n");
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${escapeHtml(safeTitle)}</title><style>body{font-family:system-ui,sans-serif;max-width:860px;margin:40px auto;padding:0 20px;background:#f8fafc;color:#0f172a}h1{font-size:24px}.meta{color:#64748b;font-size:13px;margin-bottom:24px}.msg{border-top:1px solid #cbd5e1;padding:16px 0}h3{margin:0 0 8px;font-size:14px;color:#1d4ed8}pre{white-space:pre-wrap;word-break:break-word;margin:0;font-family:inherit;line-height:1.6}</style></head><body><h1>${escapeHtml(safeTitle)}</h1><div class="meta">Exported ${escapeHtml(exportedAt)} · ${messages.length} messages · Redacted: ${redact}</div>${blocks}</body></html>`;
  }

  const lines = [`# ${safeTitle}`, "", `> Exported: ${exportedAt} | Messages: ${messages.length} | Redacted: ${redact}`, ""];
  for (const m of messages) {
    lines.push(`## ${m.role}`, "", m.text, "");
  }
  return lines.join("\n");
}
