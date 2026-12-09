import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { healCorruptedAnnotationPbtxt } from "../lib/conversation-api.mjs";

test("healCorruptedAnnotationPbtxt rejects unsafe conversation IDs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corridor-heal-"));
  try {
    assert.equal(healCorruptedAnnotationPbtxt("../evil", dir).healed, false);
    assert.equal(healCorruptedAnnotationPbtxt("../evil", dir).reason, "invalid_id");
    assert.equal(healCorruptedAnnotationPbtxt("", dir).reason, "invalid_id");
    assert.equal(healCorruptedAnnotationPbtxt("short", dir).reason, "invalid_id");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("healCorruptedAnnotationPbtxt leaves healthy .pbtxt untouched", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corridor-heal-"));
  try {
    const id = "11111111-2222-3333-4444-555555555555";
    const file = path.join(dir, `${id}.pbtxt`);
    const content = 'title:"正常会话标题"  last_user_view_time:{seconds:1796581856}\n';
    fs.writeFileSync(file, content, "utf8");

    const res = healCorruptedAnnotationPbtxt(id, dir);
    assert.equal(res.healed, false);
    assert.equal(res.reason, "healthy");
    assert.equal(fs.readFileSync(file, "utf8"), content);
    assert.equal(fs.existsSync(path.join(dir, "_corrupted_bak")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("healCorruptedAnnotationPbtxt backs up and clears NUL-corrupted .pbtxt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corridor-heal-"));
  try {
    const id = "5d0c2233-e08e-4ff3-be73-1c9c45e3be37";
    const file = path.join(dir, `${id}.pbtxt`);
    fs.writeFileSync(file, Buffer.alloc(93, 0));

    const res = healCorruptedAnnotationPbtxt(id, dir);
    assert.equal(res.healed, true);
    assert.equal(res.originalBytes, 93);
    assert.ok(fs.existsSync(res.backupPath));
    assert.equal(fs.readFileSync(res.backupPath).length, 93);
    assert.equal(fs.readFileSync(file, "utf8"), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("healCorruptedAnnotationPbtxt returns not_found when file is absent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corridor-heal-"));
  try {
    const res = healCorruptedAnnotationPbtxt("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", dir);
    assert.equal(res.healed, false);
    assert.equal(res.reason, "not_found");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
