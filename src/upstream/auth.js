import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CLIENT_VERSION, COPILOT_ORIGIN, codeBuddyHeaders, withTimeout } from "./common.js";

/**
 * WorkBuddy 账号登录（对齐 @tencent-ai/codebuddy-code 2.187.0）
 * 1. POST /auth/state 拿到 state + authUrl，对齐主域并附加 version 参数
 * 2. 用户在浏览器中打开 authUrl 完成登录
 * 3. 轮询 /auth/token 拿到 accessToken / refreshToken（pending 码 11217）
 * 4. 用令牌获取账号信息（/login/account，失败兜底 /account）
 */
const BASE = `${COPILOT_ORIGIN}/v2/plugin`;
const TRUSTED_ORIGINS = new Set(["https://www.workbuddy.cn", "https://copilot.tencent.com", "https://wb.tencentbuddy.com"]);
const TOKEN_PENDING_CODE = 11217;
const ACCOUNT_PENDING_CODE = 12151;
const REQUEST_HEADERS = { accept: "application/json", "content-type": "application/json", ...codeBuddyHeaders() };
const NO_ACCOUNT_HEADERS = {
  "X-No-Authorization": "true",
  "X-No-User-Id": "true",
  "X-No-Enterprise-Id": "true",
  "X-No-Department-Info": "true",
  "X-No-Tenant-Id": "true",
};
const NO_ID_HEADERS = {
  "X-No-User-Id": "true",
  "X-No-Enterprise-Id": "true",
  "X-No-Department-Info": "true",
  "X-No-Tenant-Id": "true",
};

export class AuthError extends Error {
  constructor(message, { status, bizCode, network = false } = {}) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.bizCode = bizCode;
    this.network = network;
  }
}

async function call(path, init, action) {
  let response;
  try {
    response = await fetch(`${BASE}${path}`, { ...init, signal: withTimeout(init.signal, 20_000) });
  } catch {
    if (init.signal?.aborted) throw new AuthError(`${action}已取消`, { network: true });
    throw new AuthError(`${action}：无法连接 WorkBuddy`, { network: true });
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new AuthError(`${action}：返回了无法解析的数据（HTTP ${response.status}）`, { status: response.status, network: response.status >= 500 });
  }
  if (!response.ok || body?.code !== 0) {
    throw new AuthError(`${action}失败（${body?.message ?? body?.msg ?? response.status}）`, {
      status: response.status,
      bizCode: body?.code,
      network: response.status >= 500,
    });
  }
  return body.data;
}

async function poll(path, headers, action, timeoutMs, signal, pendingCode) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await delay(1000, undefined, { signal });
    let response;
    try {
      response = await fetch(`${BASE}${path}`, { headers: { ...REQUEST_HEADERS, ...headers }, signal: withTimeout(signal, 15_000) });
    } catch {
      if (signal?.aborted) throw new AuthError(`${action}已取消`);
      continue;
    }
    let body;
    try {
      body = await response.json();
    } catch {
      continue;
    }
    if (response.ok && body?.code === 0 && body.data) return body.data;
    if (pendingCode && Number(body?.code) === pendingCode) continue;
    if (response.status === 401 || response.status === 403) {
      throw new AuthError(`${action}失败（${body?.message ?? body?.msg ?? response.status}）`, { status: response.status });
    }
  }
  throw new AuthError(`${action}超时`);
}

function textValue(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function tokenClaims(token) {
  if (typeof token !== "string") return {};
  try {
    const payload = token.split(".")[1];
    if (!payload) return {};
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function jwtExpiry(token) {
  const exp = Number(tokenClaims(token).exp);
  return Number.isFinite(exp) ? exp * 1000 : undefined;
}

export function calculateExpiresAt(auth, now = Date.now()) {
  const result = { ...auth };
  if (!result.expiresAt && Number.isFinite(result.expiresIn)) result.expiresAt = now + result.expiresIn * 1000;
  if (!result.refreshExpiresAt && Number.isFinite(result.refreshExpiresIn)) result.refreshExpiresAt = now + result.refreshExpiresIn * 1000;
  return result;
}

export function normalizeAccount(raw, auth) {
  const sources = [raw, raw?.account, raw?.user, raw?.userInfo, raw?.profile, raw?.data]
    .filter((source) => source && typeof source === "object");
  const read = (...keys) => textValue(...sources.flatMap((source) => keys.map((key) => source[key])));
  const claims = tokenClaims(auth?.accessToken);
  const userId = read("userId", "uid", "user_id", "id") ?? textValue(claims.userId, claims.uid, claims.user_id, claims.sub);
  const enterpriseId = read("enterpriseId", "tenantId", "enterprise_id", "tenant_id")
    ?? textValue(claims.enterpriseId, claims.tenantId, claims.enterprise_id, claims.tenant_id);
  const email = read("email", "mail", "emailAddress") ?? textValue(claims.email, claims.mail);
  const uin = read("uin", "phoneNumber", "phone", "mobile", "mobilePhone")
    ?? textValue(claims.uin, claims.phoneNumber, claims.phone_number, claims.mobile);
  const type = read("type", "accountType", "account_type");
  const displayName = read("displayName", "name", "nickname", "username", "accountName")
    ?? uin
    ?? textValue(claims.displayName, claims.name, claims.nickname, claims.username, claims.preferred_username)
    ?? email;
  return {
    ...(userId ? { userId } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(email ? { email } : {}),
    ...(uin ? { uin } : {}),
    ...(type ? { type } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

export function accountIdOf({ account, auth }) {
  if (account?.userId) return `user:${account.userId}`;
  if (account?.email) return `email:${account.email}`;
  if (account?.enterpriseId) return `enterprise:${account.enterpriseId}`;
  const token = auth?.refreshToken ?? auth?.accessToken;
  if (!token) throw new Error("登录会话缺少账号标识和令牌");
  return `token:${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;
}

export function accountLabelOf({ account, auth }) {
  return account?.displayName ?? account?.email ?? account?.userId ?? account?.enterpriseId ?? `账号 ${accountIdOf({ account, auth }).slice(-8)}`;
}

/** 距离过期不足 marginMs 时需要刷新 */
export function needsRefresh(auth, marginMs = 2 * 60_000, now = Date.now()) {
  const expiresAt = Number(auth?.expiresAt) || jwtExpiry(auth?.accessToken);
  return Number.isFinite(expiresAt) ? expiresAt <= now + marginMs : true;
}

function enterpriseHeaders(acc) {
  const enterpriseId = acc?.account?.enterpriseId;
  return {
    ...(enterpriseId ? { "X-Enterprise-Id": enterpriseId, "X-Tenant-Id": enterpriseId } : {}),
    ...(acc?.auth?.domain ? { "X-Domain": acc.auth.domain } : {}),
  };
}

export async function createLoginState(signal) {
  const data = await call("/auth/state?platform=CLI", {
    method: "POST",
    headers: { ...REQUEST_HEADERS, ...NO_ACCOUNT_HEADERS },
    body: "{}",
    signal,
  }, "创建 WorkBuddy 登录会话");
  if (!data?.state || !data?.authUrl) throw new AuthError("WorkBuddy 登录接口没有返回登录地址");
  let url;
  try {
    url = new URL(data.authUrl);
  } catch {
    throw new AuthError("WorkBuddy 返回的登录地址无效");
  }
  if (url.protocol !== "https:") throw new AuthError("WorkBuddy 返回的登录地址不是 HTTPS");
  // 对齐主域并附加客户端版本号（与 2.187.0 openAuthUrl 行为一致）
  if (TRUSTED_ORIGINS.has(url.origin)) {
    const target = new URL(COPILOT_ORIGIN);
    url.protocol = target.protocol;
    url.host = target.host;
  }
  if (!url.searchParams.has("version")) url.searchParams.set("version", CLIENT_VERSION);
  return { state: data.state, authUrl: url.toString() };
}

export async function waitForLogin(state, signal) {
  const auth = calculateExpiresAt(await poll(
    `/auth/token?state=${encodeURIComponent(state)}`,
    NO_ACCOUNT_HEADERS,
    "等待 WorkBuddy 登录",
    10 * 60_000,
    signal,
    TOKEN_PENDING_CODE,
  ));
  if (!auth.accessToken || !auth.refreshToken) throw new AuthError("WorkBuddy 登录接口没有返回完整令牌");
  const accountHeaders = { ...enterpriseHeaders({ auth }), authorization: `Bearer ${auth.accessToken}`, ...NO_ID_HEADERS };
  let rawAccount;
  try {
    rawAccount = await poll(
      `/login/account?state=${encodeURIComponent(state)}`,
      accountHeaders,
      "获取 WorkBuddy 账号",
      30_000,
      signal,
      ACCOUNT_PENDING_CODE,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    // 2.187.0 新增的直接账号查询端点作为兜底
    rawAccount = await call("/account", { method: "GET", headers: { ...REQUEST_HEADERS, ...accountHeaders }, signal }, "获取 WorkBuddy 账号");
  }
  return { auth, account: normalizeAccount(rawAccount, auth) };
}

export async function refreshAuth(acc, signal) {
  if (!acc?.auth?.refreshToken) throw new AuthError("账号缺少刷新令牌，请重新登录");
  const data = await call("/auth/token/refresh", {
    method: "POST",
    headers: {
      ...REQUEST_HEADERS,
      ...enterpriseHeaders(acc),
      "X-Refresh-Token": acc.auth.refreshToken,
      "X-Auth-Refresh-Source": "plugin",
    },
    body: "{}",
    signal,
  }, "刷新 WorkBuddy 登录令牌");
  const fresh = calculateExpiresAt(data ?? {});
  const merged = { ...acc.auth, ...fresh, refreshToken: fresh.refreshToken ?? acc.auth.refreshToken };
  // 新令牌没有给出过期时间时，丢弃旧的 expiresAt，改用 JWT exp 判断
  if (fresh.expiresAt === undefined) delete merged.expiresAt;
  if (!merged.accessToken) throw new AuthError("WorkBuddy 刷新接口没有返回访问令牌");
  return merged;
}
