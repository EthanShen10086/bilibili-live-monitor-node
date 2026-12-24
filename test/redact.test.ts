import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactError, redactText, redactValue } from "../src/redact.js";
import { log } from "../src/runtime.js";
import { appendBoundedLog } from "../src/bounded-logs.js";

test("redacts webhook URLs, bearer tokens, cookies and credential fields", () => {
  const webhook =
    "https://open.feishu.cn/open-apis/bot/v2/hook/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const text = [
    `notify ${webhook}`,
    "Authorization: Bearer tenant-token-value",
    "Cookie: SESSDATA=live-cookie; bili_jct=csrf-token",
    'tenant_access_token="t-secret-token"',
  ].join("\n");
  const redacted = redactText(text);
  assert.equal(redacted.includes("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), false);
  assert.equal(redacted.includes("tenant-token-value"), false);
  assert.equal(redacted.includes("live-cookie"), false);
  assert.equal(redacted.includes("csrf-token"), false);
  assert.equal(redacted.includes("t-secret-token"), false);
  assert.match(redacted, /\[REDACTED\]/);
  assert.deepEqual(
    redactValue({
      webhook,
      cookie: "SESSDATA=live-cookie",
      nested: { token: "abc123456" },
      room: 1616,
    }),
    {
      webhook: "[REDACTED]",
      cookie: "[REDACTED]",
      nested: { token: "[REDACTED]" },
      room: 1616,
    },
  );
  assert.equal(
    redactError(new Error(`failed calling ${webhook}`)).includes(
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    ),
    false,
  );
});

test("redacts configured environment secrets from log lines", (t) => {
  const previous = {
    FEISHU_WEBHOOK: process.env.FEISHU_WEBHOOK,
    FEISHU_WEBHOOK_SECRET: process.env.FEISHU_WEBHOOK_SECRET,
    BILI_ACCESS_KEY_SECRET: process.env.BILI_ACCESS_KEY_SECRET,
  };
  process.env.FEISHU_WEBHOOK =
    "https://open.feishu.cn/open-apis/bot/v2/hook/unit-test-hook-id";
  process.env.FEISHU_WEBHOOK_SECRET = "unit-test-secret";
  process.env.BILI_ACCESS_KEY_SECRET = "bili-access-secret";
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const line = redactText(
    `webhook=${process.env.FEISHU_WEBHOOK} secret=${process.env.FEISHU_WEBHOOK_SECRET} key=${process.env.BILI_ACCESS_KEY_SECRET}`,
  );
  assert.equal(line.includes("unit-test-hook-id"), false);
  assert.equal(line.includes("unit-test-secret"), false);
  assert.equal(line.includes("bili-access-secret"), false);
});

test("runtime logs and bounded files never persist raw credentials", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-redact-"));
  const webhook =
    "https://open.feishu.cn/open-apis/bot/v2/hook/persist-secret-hook";
  const previous = process.env.FEISHU_WEBHOOK;
  process.env.FEISHU_WEBHOOK = webhook;
  const lines: string[] = [];
  const original = console.log;
  console.log = ((line?: unknown) => {
    lines.push(String(line ?? ""));
  }) as typeof console.log;
  t.after(() => {
    console.log = original;
    if (previous === undefined) delete process.env.FEISHU_WEBHOOK;
    else process.env.FEISHU_WEBHOOK = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  log("detector_error", { code: `failed ${webhook}`, cookie: "SESSDATA=abc" });
  appendBoundedLog(
    path.join(dir, "service.log"),
    "Authorization: Bearer persist-token\nCookie: SESSDATA=persist-cookie\n",
  );
  const events = lines.join("\n");
  const service = fs.readFileSync(path.join(dir, "service.log"), "utf8");
  assert.equal(events.includes("persist-secret-hook"), false);
  assert.equal(events.includes("SESSDATA=abc"), false);
  assert.equal(service.includes("persist-token"), false);
  assert.equal(service.includes("persist-cookie"), false);
});

test(".gitignore excludes env files except the example", () => {
  const ignore = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../.gitignore"),
    "utf8",
  );
  assert.match(ignore, /^\.env\*$/m);
  assert.match(ignore, /^!\.env\.example$/m);
});
