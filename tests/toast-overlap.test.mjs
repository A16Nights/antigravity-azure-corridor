import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { injectAzureUiKit } from "../lib/azure-ui-kit.mjs";

test("native toast dismisses delayed AzureActionToast feedback", () => {
  const html = fs.readFileSync(new URL("../sidecars/corridor/index.html", import.meta.url), "utf8");
  const injected = injectAzureUiKit(html, "corridor");
  const markNative = injected.match(/const markNative = [\s\S]*?\n\s*};/)?.[0];
  assert.match(markNative, /lastNativeToastAt = Date\.now\(\);\s*hide\(\);/);
  assert.match(injected, /return \{ init, show, hide \};\s*}\)\(\);\s*window\.AzureActionToast = AzureActionToast;/);
  assert.match(html, /function showToast\(msg\) \{\s*try \{ window\.AzureActionToast\?\.hide\?\.\(\);/);
});
