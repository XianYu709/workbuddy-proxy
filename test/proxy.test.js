import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it, beforeEach, afterEach } from "node:test";
import { createApp } from "../src/server.js";
import { anthropicToOpenAI } from "../src/proxy/anthropic.js";
import { prepareUpstreamBody } from "../src/upstream/chat.js";
import { modelsFromConfig } from "../src/upstream/models.js";
import { compareVersionsLenient } from "../src/upstream/guard.js";

function rawRequest({ port, method = "GET", path: reqPath = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function makeSseResponse(events, status = 200) {
  const payload = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } });
}

describe("协议转换与模型解析单元测试", () => {
  it("modelsFromConfig 按 cli 授权列表筛选并保留服务端顺序", () => {
    const models = modelsFromConfig({
      agents: [{ name: "cli", models: ["deepseek-v4-flash", "not-exist", "glm-5.2"] }],
      models: [
        { id: "glm-5.2", name: "GLM-5.2", maxInputTokens: 1000000, maxOutputTokens: 48000, supportsReasoning: false },
        { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", maxInputTokens: 1000000, maxOutputTokens: 50000, supportsImages: true, supportsReasoning: true, onlyReasoning: true },
        { id: "hidden-model", name: "Hidden", maxInputTokens: 100000, maxOutputTokens: 8000 },
      ],
    });
    assert.deepEqual(models.map((m) => m.id), ["deepseek-v4-flash", "glm-5.2"]);
    assert.equal(models[0].supportsImages, true);
    assert.equal(models[0].onlyReasoning, true);
    assert.equal(models[1].supportsReasoning, false);
  });

  it("anthropicToOpenAI 正确转换 system、thinking、tool_use 与 tool_result", () => {
    const out = anthropicToOpenAI({
      model: "deepseek-v4-pro",
      max_tokens: 2048,
      system: "你是助手",
      thinking: { type: "enabled", budget_tokens: 8000 },
      tools: [{ name: "get_time", description: "查时间", input_schema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: "现在几点" },
        { role: "assistant", content: [{ type: "thinking", thinking: "先查时间" }, { type: "tool_use", id: "t1", name: "get_time", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "14:00" }, { type: "text", text: "告诉我" }] },
      ],
    });
    assert.equal(out.messages[0].role, "system");
    assert.equal(out.messages[2].reasoning_content, "先查时间");
    assert.equal(out.messages[2].tool_calls[0].id, "t1");
    assert.equal(out.messages[3].role, "tool");
    assert.equal(out.messages[3].tool_call_id, "t1");
    assert.equal(out.messages[4].role, "user");
    assert.equal(out.reasoning_effort, "medium");
  });

  it("prepareUpstreamBody 将 developer 转为 system 并限制 max_tokens", () => {
    const body = prepareUpstreamBody(
      { model: "m", messages: [{ role: "developer", content: "rules" }], max_completion_tokens: 999999, store: true, reasoning_effort: "high" },
      { id: "m", maxTokens: 4096, supportsReasoning: true },
    );
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.max_tokens, 4096);
    assert.equal(body.store, undefined);
    assert.equal(body.reasoning_effort, "high");
  });
});

describe("安全机制与端到端代理测试", () => {
  let tmpDir;
  let app;
  let port;
  let origFetch;

  beforeEach(async () => {
    origFetch = globalThis.fetch;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wbp-test-"));
    app = createApp({ port: 0, dataDir: tmpDir, skipUpstreamCheck: true });
    await app.start();
    port = app.config.port;
  });

  afterEach(async () => {
    globalThis.fetch = origFetch;
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("拒绝非法 Host（防 DNS Rebinding）和跨站 Origin（防 CSRF）", async () => {
    const badHost = await rawRequest({ port, path: "/health", headers: { host: "evil.example.com:3780" } });
    assert.equal(badHost.status, 403);

    const okHealth = await rawRequest({ port, path: "/health" });
    assert.equal(okHealth.status, 200);
    assert.equal(okHealth.json.ok, true);

    const badOrigin = await rawRequest({
      port,
      method: "POST",
      path: "/admin/api/auth/setup",
      headers: { origin: "https://evil.example.com", "content-type": "application/json", "x-wbp-csrf": "1" },
      body: { setupCode: app.setupCode, password: "password123" },
    });
    assert.equal(badOrigin.status, 403);

    const missingCsrf = await rawRequest({
      port,
      method: "POST",
      path: "/admin/api/auth/setup",
      headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/json" },
      body: { setupCode: app.setupCode, password: "password123" },
    });
    assert.equal(missingCsrf.status, 403);
  });

  it("完整流程：初始化密码 → 创建 Key → OpenAI / Anthropic 代理（含思考与限流）", async () => {
    const origin = `http://127.0.0.1:${port}`;
    const adminHeaders = (cookie) => ({
      origin,
      "content-type": "application/json",
      "x-wbp-csrf": "1",
      ...(cookie ? { cookie } : {}),
    });

    // 1. 错误初始化码被拒
    const badCode = await rawRequest({
      port, method: "POST", path: "/admin/api/auth/setup",
      headers: adminHeaders(),
      body: { setupCode: "WRONG-CODE", password: "password123" },
    });
    assert.equal(badCode.status, 403);

    // 2. 正确初始化码设置密码
    const setup = await rawRequest({
      port, method: "POST", path: "/admin/api/auth/setup",
      headers: adminHeaders(),
      body: { setupCode: app.setupCode, password: "password123" },
    });
    assert.equal(setup.status, 200);
    const setCookie = setup.headers["set-cookie"]?.[0] || "";
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookie = setCookie.split(";")[0];

    // 检查 state.json 文件权限为 0600
    await app.store.flush();
    const stat = fs.statSync(path.join(tmpDir, "state.json"));
    assert.equal(stat.mode & 0o777, 0o600);

    // 3. 注入一个模拟账号（有效期在未来，不触发刷新）
    app.store.state.accounts.push({
      id: "user:u_test",
      label: "测试账号",
      remark: "",
      status: "ok",
      account: { userId: "u_test", displayName: "测试账号" },
      auth: { accessToken: "fake-access-token", refreshToken: "fake-refresh-token", expiresAt: Date.now() + 3600_000 },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    app.store.state.settings.currentAccountId = "user:u_test";
    await app.store.save();

    // 4. 创建本地 Key，校验仅保存哈希
    const keyRes = await rawRequest({
      port, method: "POST", path: "/admin/api/keys",
      headers: adminHeaders(cookie),
      body: { name: "本地客户端" },
    });
    assert.equal(keyRes.status, 201);
    const secret = keyRes.json.secret;
    assert.ok(secret.startsWith("sk-wb-"));
    const savedRaw = fs.readFileSync(path.join(tmpDir, "state.json"), "utf8");
    assert.equal(savedRaw.includes(secret), false);

    // 5. Mock 上游 /v3/config 与 /v2/chat/completions
    let mode = "normal";
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.endsWith("/v3/config")) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            agents: [{ name: "cli", models: ["deepseek-v4-flash"] }],
            models: [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", maxInputTokens: 1000000, maxOutputTokens: 50000, supportsReasoning: true }],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/v2/chat/completions")) {
        if (mode === "ratelimit") {
          return new Response(JSON.stringify({
            code: 6004,
            msg: "rate limit exceeded, reset at 2026-11-27 16:00:00 UTC+8",
          }), { status: 429, headers: { "content-type": "application/json" } });
        }
        return makeSseResponse([
          { id: "c1", choices: [{ index: 0, delta: { reasoning: "思考过程" } }] },
          { id: "c1", choices: [{ index: 0, delta: { content: "你好！" } }] },
          { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ]);
      }
      throw new Error(`未预期的 fetch：${target}`);
    };

    // 6. 无 Key 返回 401
    const noAuth = await rawRequest({ port, path: "/v1/models" });
    assert.equal(noAuth.status, 401);

    // 7. OpenAI 模型列表
    const modelsRes = await rawRequest({ port, path: "/v1/models", headers: { authorization: `Bearer ${secret}` } });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.json.data[0].id, "deepseek-v4-flash");

    // 8. OpenAI 非流式（DeepSeek reasoning_content 字段）
    const openaiRes = await rawRequest({
      port, method: "POST", path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(openaiRes.status, 200);
    assert.equal(openaiRes.json.choices[0].message.reasoning_content, "思考过程");
    assert.equal(openaiRes.json.choices[0].message.content, "你好！");

    // 9. Anthropic 流式（thinking_delta + text_delta）
    const anthropicStream = await rawRequest({
      port, method: "POST", path: "/v1/messages",
      headers: { "x-api-key": secret, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: { model: "deepseek-v4-flash", max_tokens: 512, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(anthropicStream.status, 200);
    assert.match(anthropicStream.text, /event: message_start/);
    assert.match(anthropicStream.text, /thinking_delta/);
    assert.match(anthropicStream.text, /text_delta/);
    assert.match(anthropicStream.text, /event: message_stop/);

    // 10. 上游 429 限流：原样返回 429 和重置时间，并在账号上记录 lastIssue
    mode = "ratelimit";
    const rl = await rawRequest({
      port, method: "POST", path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(rl.status, 429);
    assert.equal(rl.headers["x-should-retry"], "false");
    assert.match(rl.json.error.message, /2026-11-27 16:00:00 UTC\+8/);

    const overview = await rawRequest({ port, path: "/admin/api/overview", headers: adminHeaders(cookie) });
    assert.equal(overview.status, 200);
    assert.equal(overview.json.accounts[0].lastIssue.kind, "rate_limit");
    assert.equal(overview.json.keys[0].requestCount, 3);
  });
});

describe("上游兼容性自检（宽松模式）与熔断暂停测试", () => {
  let tmpDir;
  let app;
  let origFetch;

  beforeEach(() => {
    origFetch = globalThis.fetch;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wbp-guard-"));
  });

  afterEach(async () => {
    globalThis.fetch = origFetch;
    if (app) {
      await app.close();
      app = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("compareVersionsLenient 区分一致、补丁更新与次版本/大版本更新", () => {
    assert.equal(compareVersionsLenient("2.187.0", "2.187.0").level, "ok");
    assert.equal(compareVersionsLenient("2.187.0", "2.187.2").level, "warn");
    assert.equal(compareVersionsLenient("2.187.0", "2.188.0").level, "paused");
    assert.equal(compareVersionsLenient("2.187.0", "3.0.0").level, "paused");
  });

  it("检测到次版本更新自动熔断暂停，支持临时放行、重新验证与运行期 11128 触发熔断", async () => {
    let remoteCliVersion = "2.188.0";
    let chatReturns11128 = false;
    let chatCalls = 0;

    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("codebuddy-code/latest")) {
        return new Response(JSON.stringify({ version: remoteCliVersion }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("/auth/state")) {
        return new Response(JSON.stringify({
          code: 0, data: { state: "s1", authUrl: "https://copilot.tencent.com/login?platform=CLI&state=s1" },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/v3/config")) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            agents: [{ name: "cli", models: ["deepseek-v4-flash"] }],
            models: [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", maxInputTokens: 1000000, maxOutputTokens: 50000, supportsReasoning: true }],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/v2/chat/completions")) {
        chatCalls += 1;
        if (chatReturns11128) {
          return new Response(JSON.stringify({ code: 11128, msg: "channel check failed" }), {
            status: 400, headers: { "content-type": "application/json" },
          });
        }
        return makeSseResponse([
          { id: "c2", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
        ]);
      }
      throw new Error(`未预期的 fetch：${target}`);
    };

    app = createApp({ port: 0, dataDir: tmpDir, skipUpstreamCheck: false });
    await app.start();
    const port = app.config.port;
    const origin = `http://127.0.0.1:${port}`;
    const adminHeaders = (cookie) => ({ origin, "content-type": "application/json", "x-wbp-csrf": "1", ...(cookie ? { cookie } : {}) });

    // 1. 启动检测命中次版本更新 → 自动暂停，终端报告含差异信息
    assert.equal(app.guard.isPaused(), true);
    assert.match(app.guard.formatReport(), /2\.188\.0/);
    assert.match(app.guard.formatReport(), /已熔断暂停/);

    const health = await rawRequest({ port, path: "/health" });
    assert.equal(health.json.proxyPaused, true);
    assert.equal(health.json.upstreamStatus, "paused");

    // 2. 初始化管理员 + 添加测试账号与 Key
    const setup = await rawRequest({
      port, method: "POST", path: "/admin/api/auth/setup",
      headers: adminHeaders(),
      body: { setupCode: app.setupCode, password: "password123" },
    });
    const cookie = setup.headers["set-cookie"][0].split(";")[0];
    app.store.state.accounts.push({
      id: "user:u1", label: "主号", remark: "", status: "ok",
      account: { userId: "u1" },
      auth: { accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 3600_000 },
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    app.store.state.settings.currentAccountId = "user:u1";
    await app.store.save();
    const { json: { secret } } = await rawRequest({
      port, method: "POST", path: "/admin/api/keys", headers: adminHeaders(cookie), body: { name: "测试" },
    });

    // 3. 暂停状态下，代理接口全部返回 503 且绝不向上游发请求
    const blocked = await rawRequest({
      port, method: "POST", path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers["x-should-retry"], "false");
    assert.equal(chatCalls, 0);

    // 4. 临时手动放行 → 代理可用
    const bypassRes = await rawRequest({ port, method: "POST", path: "/admin/api/upstream/bypass", headers: adminHeaders(cookie) });
    assert.equal(bypassRes.status, 200);
    assert.equal(bypassRes.json.upstream.status, "bypassed");

    const okChat = await rawRequest({
      port, method: "POST", path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(okChat.status, 200);
    assert.equal(chatCalls, 1);

    // 5. 改为补丁版本 2.187.2 并重新验证 → 宽松模式为 warn，不暂停
    remoteCliVersion = "2.187.2";
    const recheck = await rawRequest({ port, method: "POST", path: "/admin/api/upstream/check", headers: adminHeaders(cookie) });
    assert.equal(recheck.status, 200);
    assert.equal(recheck.json.upstream.status, "warn");
    assert.equal(app.guard.isPaused(), false);

    // 6. 运行中上游返回 11128 → 自动触发熔断暂停，后续请求拦截返回 503
    chatReturns11128 = true;
    const failed11128 = await rawRequest({
      port, method: "POST", path: "/v1/chat/completions",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(failed11128.status, 400);
    assert.equal(app.guard.isPaused(), true);

    const blockedAfter11128 = await rawRequest({
      port, method: "GET", path: "/v1/models",
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(blockedAfter11128.status, 503);
  });
});
