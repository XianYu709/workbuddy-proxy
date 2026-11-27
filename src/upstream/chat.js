import { COPILOT_ORIGIN, UpstreamError, accountHeaders, codeBuddyHeaders, readLimitedText, upstreamErrorFrom } from "./common.js";

const CHAT_URL = `${COPILOT_ORIGIN}/v2/chat/completions`;
const IDLE_TIMEOUT_MS = 300_000;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** 逐行解析 SSE，产出每个 data: 的 JSON 对象 */
export async function* sseEvents(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      let line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trimStart();
      if (!data) continue;
      if (data === "[DONE]") return;
      try {
        yield JSON.parse(data);
      } catch { /* 忽略无法解析的行 */ }
    }
  }
  const rest = buffer.trim();
  if (rest.startsWith("data:")) {
    const data = rest.slice(5).trim();
    if (data && data !== "[DONE]") {
      try { yield JSON.parse(data); } catch { /* ignore */ }
    }
  }
}

function effortOf(req) {
  const value = req.reasoning_effort ?? req.reasoning?.effort;
  if (typeof value === "string") return value === "none" ? "off" : value;
  if (req.thinking?.type === "disabled" || req.enable_thinking === false) return "off";
  return undefined;
}

/** 按模型能力把思考档位转换成上游认识的参数；不支持的档位直接省略，由服务端用默认值 */
function applyReasoning(body, model, effort) {
  delete body.reasoning_effort;
  delete body.reasoning;
  delete body.thinking;
  delete body.enable_thinking;
  if (!model.supportsReasoning || !effort) return;
  if (effort !== "off" && !EFFORTS.includes(effort)) return;
  const format = model.thinkingFormat ?? "openai";
  const map = model.thinkingLevelMap;

  if (effort === "off") {
    if (model.onlyReasoning) return;
    if (format === "zai" || format === "deepseek") body.thinking = { type: "disabled" };
    else if (format === "qwen") body.enable_thinking = false;
    else if (typeof map?.off === "string") body.reasoning_effort = map.off;
    return;
  }

  const value = map ? map[effort] : effort;
  if (typeof value !== "string") return;
  if (format === "zai" || format === "deepseek") {
    body.thinking = { type: "enabled" };
    body.reasoning_effort = value;
  } else if (format === "qwen") body.enable_thinking = true;
  else if (format === "openrouter") body.reasoning = { effort: value };
  else body.reasoning_effort = value;
}

/** 把下游的 OpenAI 请求整理成上游可接受的请求体 */
export function prepareUpstreamBody(req, model) {
  const effort = effortOf(req);
  const body = { ...req };
  for (const key of ["store", "metadata", "service_tier", "user", "stream_options", "max_completion_tokens", "prompt_cache_key", "safety_identifier"]) {
    delete body[key];
  }
  body.model = model.id;
  body.stream = true;
  body.stream_options = { include_usage: true };

  const maxTokens = Number(req.max_tokens ?? req.max_completion_tokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = Math.min(Math.floor(maxTokens), model.maxTokens);
  else delete body.max_tokens;

  body.messages = (req.messages ?? []).map((message) =>
    message?.role === "developer" ? { ...message, role: "system" } : message);

  if (!Array.isArray(body.tools) || body.tools.length === 0) {
    delete body.tools;
    delete body.tool_choice;
    delete body.parallel_tool_calls;
  }
  applyReasoning(body, model, effort ?? undefined);
  return body;
}

/**
 * 发起上游流式请求。HTTP 层错误在返回前抛出（此时还没给客户端写响应头），
 * 流内错误在迭代时抛出。
 */
export async function openChatStream(acc, body, signal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS);
  };
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
  arm();

  let response;
  try {
    response = await fetch(CHAT_URL, {
      method: "POST",
      headers: {
        ...codeBuddyHeaders(),
        accept: "text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${acc.auth.accessToken}`,
        ...accountHeaders(acc),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    cleanup();
    if (signal?.aborted) throw new UpstreamError("客户端已取消请求", { status: 499 });
    if (controller.signal.aborted) throw new UpstreamError("WorkBuddy 上游响应超时", { status: 504 });
    throw new UpstreamError(`无法连接 WorkBuddy 推理接口：${error.message}`);
  }

  if (!response.ok) {
    const text = await readLimitedText(response);
    cleanup();
    let data;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    throw upstreamErrorFrom(response.status, data, text);
  }

  const contentType = response.headers.get("content-type") ?? "";
  return (async function* stream() {
    try {
      if (!contentType.includes("event-stream")) {
        const text = await response.text();
        let data;
        try { data = JSON.parse(text); } catch {
          throw new UpstreamError("WorkBuddy 上游返回了无法解析的响应");
        }
        if (Array.isArray(data?.choices)) {
          yield data;
          return;
        }
        throw upstreamErrorFrom(response.status, data, text);
      }
      for await (const event of sseEvents(response.body)) {
        arm();
        if (event?.error || (event?.code !== undefined && event.code !== 0 && !event.choices)) {
          throw upstreamErrorFrom(200, event);
        }
        yield event;
      }
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      if (signal?.aborted) throw new UpstreamError("客户端已取消请求", { status: 499 });
      if (controller.signal.aborted) throw new UpstreamError("WorkBuddy 上游流式响应超时", { status: 504 });
      throw new UpstreamError(`读取 WorkBuddy 上游响应失败：${error.message}`);
    } finally {
      cleanup();
      controller.abort();
    }
  })();
}
