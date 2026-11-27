import { HttpError, randomId, readJsonBody, sendJson } from "../util.js";
import { sha256 } from "../security.js";
import { UpstreamError } from "../upstream/common.js";
import { openChatStream, prepareUpstreamBody } from "../upstream/chat.js";
import { collect, openAICompletionFromCollected, writeOpenAIStream } from "./openai.js";
import { anthropicMessageFromCollected, anthropicToOpenAI, estimateTokens, writeAnthropicStream } from "./anthropic.js";

const MAX_BODY = 32 * 1024 * 1024;
const CHAT_ROUTES = {
  "/v1/chat/completions": "openai",
  "/chat/completions": "openai",
  "/v1/messages": "anthropic",
  "/anthropic/v1/messages": "anthropic",
};
const COUNT_ROUTES = new Set(["/v1/messages/count_tokens", "/anthropic/v1/messages/count_tokens"]);
const MODEL_ROUTES = new Set(["/v1/models", "/models", "/anthropic/v1/models"]);

function openaiErrorType(status) {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status < 500) return "invalid_request_error";
  return "api_error";
}

function anthropicErrorType(status) {
  return openaiErrorType(status) === "rate_limit_error" ? "rate_limit_error" : openaiErrorType(status);
}

function sendProxyError(res, protocol, error) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
  if (status >= 500 && !(error instanceof UpstreamError) && !(error instanceof HttpError)) console.error("[proxy]", error);
  const headers = (error.kind === "rate_limit" || error.kind === "paused") ? { "x-should-retry": "false" } : {};
  const message = error.message || "代理内部错误";
  if (protocol === "anthropic") {
    sendJson(res, status, { type: "error", error: { type: anthropicErrorType(status), message } }, headers);
  } else {
    sendJson(res, status, { error: { message, type: openaiErrorType(status), code: error.code || null } }, headers);
  }
}

export function createProxy({ store, accounts, logs, guard }) {
  function tokenOf(req) {
    const auth = req.headers.authorization;
    if (typeof auth === "string" && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
    const apiKey = req.headers["x-api-key"];
    return typeof apiKey === "string" ? apiKey.trim() : "";
  }

  function authenticate(req) {
    const token = tokenOf(req);
    if (!token) throw new HttpError(401, "缺少 API Key（请使用 Authorization: Bearer 或 x-api-key）");
    const hash = sha256(token);
    const key = store.state.keys.find((item) => item.hash === hash);
    if (!key) throw new HttpError(401, "API Key 无效");
    if (!key.enabled) throw new HttpError(403, "API Key 已停用");
    return key;
  }

  function assertNotPaused() {
    if (!guard?.isPaused()) return;
    const snap = guard.snapshot();
    const reason = snap.pauseReason || "检测到上游更新或接口异常";
    throw new HttpError(
      503,
      `WorkBuddy 代理服务已熔断暂停，等待开发调试：${reason}。请打开管理后台查看诊断详情。`,
      { code: "upstream_paused", kind: "paused" },
    );
  }

  function accountFor(key) {
    const acc = accounts.resolveForKey(key);
    if (!acc) throw new HttpError(503, "还没有可用的 WorkBuddy 账号，请先在管理页添加");
    return acc;
  }

  async function modelFor(key, acc, requested) {
    const models = await accounts.getModels(acc);
    let model = models.find((m) => m.id === requested);
    if (!model && key.fallbackModel) model = models.find((m) => m.id === key.fallbackModel);
    if (!model) {
      throw new HttpError(404, `模型「${requested ?? "未指定"}」在账号「${acc.label}」下不可用。可用模型：${models.map((m) => m.id).join(", ")}`, { code: "model_not_found" });
    }
    return model;
  }

  async function* track(chunks, entry) {
    for await (const chunk of chunks) {
      if (chunk.usage) entry.usage = { input: chunk.usage.prompt_tokens ?? 0, output: chunk.usage.completion_tokens ?? 0 };
      yield chunk;
    }
  }

  async function handleChat(req, res, protocol) {
    const started = Date.now();
    const key = authenticate(req);
    assertNotPaused();
    const body = await readJsonBody(req, MAX_BODY);
    const clientStream = body.stream === true;
    const openaiReq = protocol === "anthropic" ? anthropicToOpenAI(body) : body;
    if (!Array.isArray(openaiReq.messages) || openaiReq.messages.length === 0) throw new HttpError(400, "messages 不能为空");
    const acc = accountFor(key);

    key.requestCount = (key.requestCount ?? 0) + 1;
    key.lastUsedAt = started;
    store.saveSoon();

    const entry = { id: randomId(6), at: started, keyName: key.name, accountLabel: acc.label, protocol, model: openaiReq.model ?? "", stream: clientStream, status: 0 };
    try {
      const model = await modelFor(key, acc, openaiReq.model);
      entry.model = model.id;
      const upstreamBody = prepareUpstreamBody(openaiReq, model);
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) controller.abort();
      });
      const chunks = track(await accounts.withAuthRetry(acc, () => openChatStream(acc, upstreamBody, controller.signal)), entry);
      if (clientStream) {
        if (protocol === "anthropic") await writeAnthropicStream(res, chunks, model.id);
        else await writeOpenAIStream(res, chunks, { model: model.id, includeUsage: body.stream_options?.include_usage === true });
      } else {
        const result = await collect(chunks);
        sendJson(res, 200, protocol === "anthropic" ? anthropicMessageFromCollected(result, model.id) : openAICompletionFromCollected(result, model.id));
      }
      entry.status = 200;
      accounts.clearIssue(acc);
    } catch (error) {
      entry.status = error.status ?? 500;
      entry.error = error.message;
      if (error instanceof UpstreamError) {
        if (error.kind === "rate_limit" || error.kind === "quota") accounts.noteIssue(acc, error);
        if (error.code === "11128" || error.code === "11-128") {
          guard?.tripRuntime("运行中触发上游渠道校验失败（业务码 11128），已自动熔断暂停等待调试", error.message);
          console.warn("\n[guard] 检测到业务码 11128，代理服务已自动熔断暂停！请在管理后台查看详情。\n");
        }
      }
      throw error;
    } finally {
      entry.durationMs = Date.now() - started;
      logs.push(entry);
    }
  }

  async function handleModels(req, res, protocol) {
    const key = authenticate(req);
    assertNotPaused();
    const models = await accounts.getModels(accountFor(key));
    if (protocol === "anthropic") {
      sendJson(res, 200, {
        data: models.map((m) => ({ type: "model", id: m.id, display_name: m.name, created_at: "1970-01-01T00:00:00Z" })),
        has_more: false,
        first_id: models[0]?.id ?? null,
        last_id: models.at(-1)?.id ?? null,
      });
    } else {
      sendJson(res, 200, {
        object: "list",
        data: models.map((m) => ({
          id: m.id,
          object: "model",
          created: 0,
          owned_by: "workbuddy",
          name: m.name,
          context_length: m.contextWindow,
          max_output_tokens: m.maxTokens,
        })),
      });
    }
  }

  return {
    async handle(req, res, url) {
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const chatProtocol = CHAT_ROUTES[path];
      const anthropicLike = Boolean(req.headers["anthropic-version"]) || path.startsWith("/anthropic/");
      const protocol = chatProtocol ?? (anthropicLike ? "anthropic" : "openai");
      if (!chatProtocol && !COUNT_ROUTES.has(path) && !MODEL_ROUTES.has(path)) return false;
      try {
        if (chatProtocol) {
          if (req.method !== "POST") throw new HttpError(405, "仅支持 POST");
          await handleChat(req, res, chatProtocol);
        } else if (COUNT_ROUTES.has(path)) {
          if (req.method !== "POST") throw new HttpError(405, "仅支持 POST");
          authenticate(req);
          assertNotPaused();
          const body = await readJsonBody(req, MAX_BODY);
          sendJson(res, 200, { input_tokens: estimateTokens(body) });
        } else {
          if (req.method !== "GET") throw new HttpError(405, "仅支持 GET");
          await handleModels(req, res, protocol);
        }
      } catch (error) {
        sendProxyError(res, protocol, error);
      }
      return true;
    },
  };
}
