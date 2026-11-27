// 2.187.0 起中国区主域为 www.workbuddy.cn（copilot.tencent.com 为备选）
export const COPILOT_ORIGIN = "https://www.workbuddy.cn";
export const CLIENT_VERSION = "2.187.0";

/** 上游要求的 CodeBuddy CLI 客户端标识（与原插件保持一致） */
export function codeBuddyHeaders(extra = {}) {
  return {
    "user-agent": `CLI/${CLIENT_VERSION} CodeBuddy/${CLIENT_VERSION}`,
    "x-product": "SaaS",
    "x-ide-type": "CLI",
    "x-ide-name": "CodeBuddy",
    "x-ide-version": CLIENT_VERSION,
    ...extra,
  };
}

/** 令牌模式下推理请求附带的账号头 */
export function accountHeaders(acc) {
  const headers = {};
  if (acc?.account?.userId) headers["X-User-Id"] = acc.account.userId;
  if (acc?.account?.enterpriseId) {
    headers["X-Enterprise-Id"] = acc.account.enterpriseId;
    headers["X-Tenant-Id"] = acc.account.enterpriseId;
  }
  if (acc?.auth?.domain) headers["X-Domain"] = acc.auth.domain;
  return headers;
}

const QUOTA_CODES = new Set(["10101", "10102", "10103", "10104", "10105", "10106", "10107", "10108", "6007", "6008", "6009", "-1001", "-1002"]);
const RATE_LIMIT_CODES = new Set(["6004", "6005", "6006", "11001"]);
const QUOTA_RE = /(余额|积分|点数|额度|配额)\s*(不足|耗尽|用完|不够|已用尽)|insufficient[_\s]?(quota|credit|balance)|exceeded[_\s]?(quota|credit)|quota[_\s]?exceeded/i;
const RATE_RE = /(频率|限流|调用次数|请求过于频繁|rate[\s_-]?limit|too many requests)/i;

export class UpstreamError extends Error {
  constructor(message, { status = 502, code = "", kind = "other", resetAt } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
    this.code = code;
    this.kind = kind;
    if (resetAt) this.resetAt = resetAt;
  }
}

export function parseResetAt(message) {
  if (typeof message !== "string") return undefined;
  const match = message.match(/\b(20\d{2}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC\+8\b/);
  return match ? `${match[1]} UTC+8` : undefined;
}

/** 把上游错误（HTTP 错误体或流内错误事件）统一成 UpstreamError */
export function upstreamErrorFrom(status, data, rawText = "") {
  const code = String(data?.code ?? data?.error?.code ?? "");
  const upstreamMsg = String(data?.msg ?? data?.message ?? data?.error?.message ?? (rawText || "").slice(0, 200)).trim();
  let kind = "other";
  if (QUOTA_CODES.has(code) || QUOTA_RE.test(upstreamMsg)) kind = "quota";
  else if (RATE_LIMIT_CODES.has(code) || status === 429 || RATE_RE.test(upstreamMsg)) kind = "rate_limit";
  else if (status === 401 || status === 403) kind = "auth";

  let hint = "";
  let resetAt;
  if (code === "11128" || code === "11-128") hint = "渠道校验未通过（上游客户端兼容性校验）";
  else if (kind === "rate_limit") {
    resetAt = parseResetAt(upstreamMsg);
    hint = `当前模型调用频率已达上限${resetAt ? `，预计 ${resetAt} 重置` : "，请稍后再试"}`;
  } else if (kind === "quota") hint = "账号积分 / 额度不足";
  else if (kind === "auth") hint = "账号令牌无效或无权限";

  const clientStatus = status >= 400
    ? status
    : kind === "rate_limit" || kind === "quota" ? 429 : kind === "auth" ? 401 : 502;
  const message = `WorkBuddy 上游错误（HTTP ${status}${code ? `，业务码 ${code}` : ""}）`
    + (hint ? `：${hint}` : "")
    + (upstreamMsg ? `。上游信息：${upstreamMsg}` : "");
  return new UpstreamError(message, { status: clientStatus, code, kind, resetAt });
}

export async function readLimitedText(response, limit = 16_384) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch { /* ignore */ } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8").slice(0, limit);
}

export function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
