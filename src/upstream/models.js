import { COPILOT_ORIGIN, UpstreamError, codeBuddyHeaders, readLimitedText, upstreamErrorFrom } from "./common.js";

// 服务端未返回容量信息时的兜底值：[上下文, 最大输出, 支持图片]
const FALLBACK = {
  "hy3": [192000, 64000, true],
  "glm-5.2": [1000000, 48000, false],
  "glm-5.1": [200000, 48000, false],
  "glm-5v-turbo": [200000, 64000, true],
  "minimax-m3-pay": [512000, 128000, true],
  "minimax-m2.7": [200000, 48000, true],
  "kimi-k3-2": [1000000, 32000, true],
  "kimi-k2.7": [256000, 32000, true],
  "kimi-k2.6": [256000, 32000, true],
  "deepseek-v4-pro": [1000000, 50000, true],
  "deepseek-v4-flash": [1000000, 50000, true],
};
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

const positive = (...values) => values.find((v) => Number.isSafeInteger(v) && v > 0);

export function modelsFromConfig(data) {
  const agents = Array.isArray(data?.agents) ? data.agents : data?.agent?.agents;
  const cli = Array.isArray(agents) ? agents.find((agent) => agent?.name === "cli") : undefined;
  const allowed = Array.isArray(cli?.models) ? cli.models : [];
  const byId = new Map((Array.isArray(data?.models) ? data.models : []).map((m) => [m?.id, m]));
  return allowed.flatMap((id) => {
    const raw = byId.get(id);
    if (!raw) return [];
    const fb = FALLBACK[id];
    const contextWindow = positive(raw.maxInputTokens, raw.maxAllowedSize, fb?.[0]);
    const maxTokens = positive(raw.maxOutputTokens, fb?.[1]);
    if (!contextWindow || !maxTokens) return [];
    const supportsReasoning = raw.supportsReasoning ?? (fb ? true : raw.onlyReasoning === true);
    let thinkingLevelMap;
    if (raw.thinkingLevelMap && typeof raw.thinkingLevelMap === "object") {
      thinkingLevelMap = {};
      for (const level of ["off", ...EFFORTS]) {
        const value = raw.thinkingLevelMap[level];
        thinkingLevelMap[level] = typeof value === "string" ? value : null;
      }
    }
    return [{
      id,
      name: typeof raw.name === "string" && raw.name ? raw.name : id,
      contextWindow,
      maxTokens,
      supportsImages: raw.supportsImages === true || fb?.[2] === true,
      supportsReasoning: supportsReasoning === true,
      onlyReasoning: raw.onlyReasoning === true,
      defaultEffort: EFFORTS.includes(raw.reasoning?.effort) ? raw.reasoning.effort : undefined,
      thinkingLevelMap,
      thinkingFormat: typeof raw.thinkingFormat === "string" ? raw.thinkingFormat : undefined,
    }];
  });
}

export async function fetchModels(acc) {
  let response;
  try {
    response = await fetch(`${COPILOT_ORIGIN}/v3/config`, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${acc.auth.accessToken}`,
        ...codeBuddyHeaders(),
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new UpstreamError(`无法连接 WorkBuddy 模型配置接口：${error.message}`);
  }
  if (!response.ok) {
    const text = await readLimitedText(response);
    let data;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    throw upstreamErrorFrom(response.status, data, text);
  }
  const body = await response.json();
  if (body?.code !== 0) throw new UpstreamError(`WorkBuddy 模型配置接口错误：${body?.msg ?? body?.code}`);
  const models = modelsFromConfig(body.data);
  if (models.length === 0) throw new UpstreamError("WorkBuddy 没有返回该账号可用的 CLI 模型");
  return models;
}
