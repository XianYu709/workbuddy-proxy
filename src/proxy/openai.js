import { randomId } from "../util.js";

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

/** 兼容各家的思考字段：reasoning_content（DeepSeek）/ reasoning / thinking */
export function reasoningOf(delta) {
  const value = delta?.reasoning_content ?? delta?.reasoning ?? delta?.reasoning_text ?? delta?.thinking;
  if (typeof value === "string") return value;
  if (typeof value?.content === "string") return value.content;
  if (typeof value?.text === "string") return value.text;
  return "";
}

/** 工具调用分片的归并键：优先 index，其次 id，最后沿用上一个 */
export function toolSlotKey(toolCall, position, lastKey) {
  if (toolCall.index !== undefined && toolCall.index !== null) return `i${toolCall.index}`;
  if (toolCall.id) return `id${toolCall.id}`;
  return lastKey ?? `p${position}`;
}

/** 把上游流聚合成一次完整结果（用于非流式响应） */
export async function collect(chunks) {
  const result = { id: null, created: null, content: "", reasoning: "", toolCalls: [], finishReason: null, usage: null };
  const slots = new Map();
  let lastKey;
  for await (const chunk of chunks) {
    result.id ??= chunk.id ?? null;
    result.created ??= chunk.created ?? null;
    if (chunk.usage) result.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? choice.message ?? {};
    if (typeof delta.content === "string") result.content += delta.content;
    result.reasoning += reasoningOf(delta);
    (delta.tool_calls ?? []).forEach((toolCall, position) => {
      const key = toolSlotKey(toolCall, position, lastKey);
      lastKey = key;
      let slot = slots.get(key);
      if (!slot) {
        slot = { id: "", type: "function", function: { name: "", arguments: "" } };
        slots.set(key, slot);
      }
      if (toolCall.id) slot.id = toolCall.id;
      const name = toolCall.function?.name;
      if (name && slot.function.name !== name) slot.function.name = slot.function.name ? slot.function.name + name : name;
      if (typeof toolCall.function?.arguments === "string") slot.function.arguments += toolCall.function.arguments;
    });
    if (choice.finish_reason) result.finishReason = choice.finish_reason;
  }
  result.toolCalls = [...slots.values()].map((slot) => ({ ...slot, id: slot.id || `call_${randomId(12)}` }));
  return result;
}

export function openAICompletionFromCollected(result, model) {
  const message = { role: "assistant", content: result.content || (result.toolCalls.length ? null : "") };
  if (result.reasoning) message.reasoning_content = result.reasoning;
  if (result.toolCalls.length) message.tool_calls = result.toolCalls;
  return {
    id: result.id ?? `chatcmpl-${randomId(12)}`,
    object: "chat.completion",
    created: result.created ?? Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: result.finishReason ?? (result.toolCalls.length ? "tool_calls" : "stop"),
    }],
    ...(result.usage ? { usage: result.usage } : {}),
  };
}

function normalizeChoice(choice) {
  let delta = choice.delta;
  if (!delta && choice.message) delta = choice.message;
  if (!delta) return choice;
  const reasoning = reasoningOf(delta);
  if (reasoning && delta.reasoning_content === undefined) delta = { ...delta, reasoning_content: reasoning };
  const { message: _ignored, ...rest } = choice;
  return { ...rest, delta };
}

/**
 * OpenAI 流式输出。响应头延迟到第一个数据块再写，
 * 这样上游一开始就报错时，客户端还能收到正确的 HTTP 状态码。
 */
export async function writeOpenAIStream(res, chunks, { model, includeUsage }) {
  let started = false;
  const head = () => {
    if (!started) {
      started = true;
      res.writeHead(200, SSE_HEADERS);
    }
  };
  try {
    for await (const chunk of chunks) {
      const out = { ...chunk, object: "chat.completion.chunk", model };
      if (Array.isArray(out.choices)) out.choices = out.choices.map(normalizeChoice);
      const empty = !Array.isArray(out.choices) || out.choices.length === 0;
      if (!includeUsage) {
        if (empty) continue;
        delete out.usage;
      }
      head();
      res.write(`data: ${JSON.stringify(out)}\n\n`);
    }
    head();
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (error) {
    if (started) {
      res.write(`data: ${JSON.stringify({ error: { message: error.message, type: "upstream_error", code: error.code || null } })}\n\n`);
      res.end();
    }
    throw error;
  }
}
