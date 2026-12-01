// 苍蓝回廊 · 完整会话脱敏导出器（Wave 2 P1 · 借鉴 SpecStory / opencode-export）
import fs from "node:fs";

const SECRET_RULES = [
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GH_TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_PAT]"],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_GOOGLE_KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/((?:Authorization|Bearer)\s*[:=]?\s*Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1[REDACTED_BEARER]"]
];

export function redactSecretsExtended(text) {
  let out = String(text ?? "");
  for (const [re, rep] of SECRET_RULES) {
    out = out.replace(re, rep);
  }
  return out;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function parseTranscriptMessages(transcriptPath, { includeTools = false, redact = true } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const messages = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const type = String(rec?.type || "").toUpperCase();
    const body = rec.content ?? rec.text ?? rec.message ?? "";
    const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
    if (!text.trim()) continue;
    if (type === "USER_INPUT" || rec.role === "user") {
      messages.push({ role: "User", text: redact ? redactSecretsExtended(text) : text });
    } else if (type === "ASSISTANT_RESPONSE" || type === "MODEL_RESPONSE" || rec.role === "assistant") {
      messages.push({ role: "Assistant", text: redact ? redactSecretsExtended(text) : text });
    } else if (includeTools && (type.includes("TOOL") || rec.toolName)) {
      messages.push({ role: `Tool (${rec.toolName || type})`, text: redact ? redactSecretsExtended(text) : text });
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
