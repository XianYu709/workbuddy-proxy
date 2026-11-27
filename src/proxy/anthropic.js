import { randomId } from "../util.js";
import { SSE_HEADERS, reasoningOf, toolSlotKey } from "./openai.js";

/* ---------- 请求：Anthropic Messages → OpenAI Chat Completions ---------- */

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n");
}

function imageUrl(source) {
  if (source?.type === "base64" && source.data) return `data:${source.media_type ?? "image/png"};base64,${source.data}`;
  if (source?.type === "url" && source.url) return source.url;
  return undefined;
}

function effortFromAnthropic(body) {
  const effort = body.output_config?.effort;
  if (["low", "medium", "high", "xhigh", "max"].includes(effort)) return effort;
  const thinking = body.thinking;
  if (thinking?.type === "disabled") return "off";
  if (thinking?.type === "enabled") {
    const budget = Number(thinking.budget_tokens) || 0;
    if (budget && budget < 4096) return "low";
    if (budget && budget < 16384) return "medium";
    return "high";
  }
  return undefined;
}

function convertToolChoice(choice) {
  if (!choice) return undefined;
  if (choice.type === "auto") return "auto";
  if (choice.type === "any") return "required";
  if (choice.type === "none") return "none";
  if (choice.type === "tool" && choice.name) return { type: "function", function: { name: choice.name } };
  return undefined;
}

export function anthropicToOpenAI(body) {
  const messages = [];
  const system = typeof body.system === "string" ? body.system : textOf(body.system);
  if (system) messages.push({ role: "system", content: system });

  for (const message of body.messages ?? []) {
    const blocks = typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message.content) ? message.content : [];

    if (message.role === "assistant") {
      let text = "";
      let reasoning = "";
      const toolCalls = [];
      for (const block of blocks) {
        if (block?.type === "text") text += block.text ?? "";
        else if (block?.type === "thinking") reasoning += block.thinking ?? "";
        else if (block?.type === "tool_use") {
          toolCalls.push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
        }
      }
      const out = { role: "assistant", content: text || (toolCalls.length ? null : "") };
      if (reasoning) out.reasoning_content = reasoning;
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }

    // user：tool_result 必须紧跟在 assistant 的 tool_calls 之后，先输出 tool 消息
    const parts = [];
    for (const block of blocks) {
      if (block?.type === "tool_result") {
        const inner = typeof block.content === "string" ? [{ type: "text", text: block.content }] : Array.isArray(block.content) ? block.content : [];
        let text = inner.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n");
        const images = inner.filter((b) => b?.type === "image").map((b) => imageUrl(b.source)).filter(Boolean);
        if (images.length) {
          text += `${text ? "\n" : ""}[工具返回了 ${images.length} 张图片，见下一条消息]`;
          for (const url of images) parts.push({ type: "image_url", image_url: { url } });
        }
        messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: block.is_error ? `[错误] ${text}` : text });
      } else if (block?.type === "text") {
        parts.push({ type: "text", text: block.text ?? "" });
      } else if (block?.type === "image") {
        const url = imageUrl(block.source);
        if (url) parts.push({ type: "image_url", image_url: { url } });
      } else if (block?.type === "document" && block.source?.type === "text") {
        parts.push({ type: "text", text: block.source.data ?? "" });
      }
    }
    if (parts.length) {
      const onlyText = parts.every((p) => p.type === "text");
      messages.push({ role: "user", content: onlyText ? parts.map((p) => p.text).join("\n") : parts });
    }
  }

  const tools = (body.tools ?? [])
    .filter((tool) => tool?.name && tool.input_schema)
    .map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description ?? "", parameters: tool.input_schema } }));

  const out = { model: body.model, messages, stream: true };
  if (body.max_tokens) out.max_tokens = body.max_tokens;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  if (tools.length) {
    out.tools = tools;
    const toolChoice = convertToolChoice(body.tool_choice);
    if (toolChoice) out.tool_choice = toolChoice;
    if (body.tool_choice?.disable_parallel_tool_use) out.parallel_tool_calls = false;
  }
  const effort = effortFromAnthropic(body);
  if (effort) out.reasoning_effort = effort;
  return out;
}

export function estimateTokens(body) {
  const text = JSON.stringify({ system: body.system, messages: body.messages, tools: body.tools });
  return Math.max(1, Math.ceil(text.length / 3));
}

/* ---------- 响应：OpenAI 流 → Anthropic 事件 ---------- */

function stopReason(finish, hasTools) {
  if (finish === "length") return "max_tokens";
  if (finish === "tool_calls" || (hasTools && (finish === "stop" || !finish))) return "tool_use";
  return "end_turn";
}

function anthropicUsage(usage) {
  return {
    input_tokens: usage?.prompt_tokens ?? 0,
    output_tokens: usage?.completion_tokens ?? 0,
    ...(usage?.prompt_tokens_details?.cached_tokens ? { cache_read_input_tokens: usage.prompt_tokens_details.cached_tokens } : {}),
  };
}

export async function writeAnthropicStream(res, chunks, model) {
  let started = false;
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const head = () => {
    if (started) return;
    started = true;
    res.writeHead(200, SSE_HEADERS);
    send("message_start", {
      type: "message_start",
      message: {
        id: `msg_${randomId(12)}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  };

  let index = -1;
  let current = null;
  const toolBlocks = new Map();
  let lastToolKey;
  let usage = null;
  let finish = null;

  const close = () => {
    if (current === null) return;
    send("content_block_stop", { type: "content_block_stop", index });
    current = null;
  };
  const open = (type, block) => {
    close();
    index += 1;
    current = type;
    send("content_block_start", { type: "content_block_start", index, content_block: block });
  };

  try {
    for await (const chunk of chunks) {
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? choice.message ?? {};
      const reasoning = reasoningOf(delta);
      if (reasoning) {
        head();
        if (current !== "thinking") open("thinking", { type: "thinking", thinking: "" });
        send("content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: reasoning } });
      }
      if (typeof delta.content === "string" && delta.content) {
        head();
        if (current !== "text") open("text", { type: "text", text: "" });
        send("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: delta.content } });
      }
      (delta.tool_calls ?? []).forEach((toolCall, position) => {
        head();
        const key = toolSlotKey(toolCall, position, lastToolKey);
        lastToolKey = key;
        if (!toolBlocks.has(key)) {
          open("tool", { type: "tool_use", id: toolCall.id || `toolu_${randomId(12)}`, name: toolCall.function?.name ?? "", input: {} });
          toolBlocks.set(key, index);
        }
        const args = toolCall.function?.arguments;
        if (typeof args === "string" && args) {
          send("content_block_delta", { type: "content_block_delta", index: toolBlocks.get(key), delta: { type: "input_json_delta", partial_json: args } });
        }
      });
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    head();
    close();
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason(finish, toolBlocks.size > 0), stop_sequence: null },
      usage: anthropicUsage(usage),
    });
    send("message_stop", { type: "message_stop" });
    res.end();
  } catch (error) {
    if (started) {
      send("error", { type: "error", error: { type: "api_error", message: error.message } });
      res.end();
    }
    throw error;
  }
}

export function anthropicMessageFromCollected(result, model) {
  const content = [];
  if (result.reasoning) content.push({ type: "thinking", thinking: result.reasoning, signature: "" });
  if (result.content) content.push({ type: "text", text: result.content });
  for (const call of result.toolCalls) {
    let input = {};
    try { input = call.function.arguments ? JSON.parse(call.function.arguments) : {}; } catch { input = {}; }
    content.push({ type: "tool_use", id: call.id, name: call.function.name, input });
  }
  return {
    id: `msg_${randomId(12)}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason(result.finishReason, result.toolCalls.length > 0),
    stop_sequence: null,
    usage: anthropicUsage(result.usage),
  };
}
