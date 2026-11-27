/**
 * 积分 / 今日用量 / 签到
 * 这些接口在 www.codebuddy.cn 网页端，使用浏览器 UA + Bearer 令牌。
 */
const DEFAULT_BILLING_HOST = "https://www.codebuddy.cn";
const ALLOWED_HOSTS = ["codebuddy.cn", "www.codebuddy.cn", "workbuddy.cn", "www.workbuddy.cn"];
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
const ENTERPRISE_EDITIONS = new Set(["ultimate", "exclusive"]);
const ALREADY_CHECKED = 10001;

const REMAINING_FIELDS = ["SlicePeriodCapacityRemainPrecise", "SlicePeriodCapacityRemain", "CycleCapacityRemainPrecise", "CycleCapacityRemain", "CapacityRemainPrecise", "CapacityRemain", "RemainPrecise", "Remain", "Remaining", "Balance"];
const TOTAL_FIELDS = ["SlicePeriodCapacitySizePrecise", "SlicePeriodCapacitySize", "CycleCapacitySizePrecise", "CycleCapacitySize", "CycleCapacityPrecise", "CycleCapacity", "CapacityPrecise", "Capacity", "TotalCapacityPrecise", "TotalCapacity", "PackageCapacity", "Quota", "Amount"];
const EXPIRY_FIELDS = ["DeductionEndTime", "ExpiredTime", "SlicePeriodEndTime", "PackageEndTime", "EndTime", "CycleEndTime", "ExpireTime", "ExpirationTime", "ValidEndTime", "ValidPeriodEndTime", "EndAt", "ExpireAt"];
const LABEL_FIELDS = ["PackageName", "PackageTypeName", "AccountName", "ProductName", "Name", "RuleName", "Description"];
const PAGE_SIZE = 100;
const MAX_USAGE_PAGES = 100;

export class BillingError extends Error {
  constructor(message, bizCode) {
    super(message);
    this.name = "BillingError";
    this.bizCode = bizCode;
  }
}

function billingHost(acc) {
  const value = acc?.auth?.domain;
  if (typeof value !== "string" || !value.trim()) return DEFAULT_BILLING_HOST;
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    if (url.protocol !== "https:" || !ALLOWED_HOSTS.includes(url.hostname.toLowerCase())) return DEFAULT_BILLING_HOST;
    return url.origin;
  } catch {
    return DEFAULT_BILLING_HOST;
  }
}

function billingHeaders(acc, host, enterpriseId) {
  const token = String(acc?.auth?.accessToken ?? "").trim();
  if (!token) throw new BillingError("登录令牌为空");
  const headers = {
    accept: "application/json, text/plain, */*",
    "content-type": "application/json",
    "x-client-platform": "web",
    origin: host,
    referer: `${host}/profile/plans-usage`,
    authorization: `Bearer ${token}`,
    "user-agent": BROWSER_UA,
  };
  const domain = String(acc?.auth?.domain ?? "").trim();
  if (domain) headers["x-domain"] = domain;
  const userId = String(acc?.account?.userId ?? "").trim();
  if (userId) headers["x-user-id"] = userId;
  if (enterpriseId) {
    headers["x-enterprise-id"] = String(enterpriseId);
    headers["x-tenant-id"] = String(enterpriseId);
  }
  return headers;
}

async function readJson(response, action) {
  const raw = await response.text();
  if (!raw.trim()) throw new BillingError(`${action}返回空响应（HTTP ${response.status}）`);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new BillingError(`${action}返回了无法解析的数据（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    throw new BillingError(`${action} HTTP ${response.status}：${payload?.msg ?? payload?.message ?? raw.slice(0, 120)}`, payload?.code);
  }
  if (payload?.code !== undefined && payload.code !== null && payload.code !== 0) {
    throw new BillingError(`${action}失败（${payload.msg ?? payload.message ?? `code=${payload.code}`}）`, payload.code);
  }
  return payload;
}

async function request(url, acc, { method = "POST", body, action, host, enterpriseId, timeoutMs = 12_000 }) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: billingHeaders(acc, host, enterpriseId),
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new BillingError(`${action}无法连接：${error.message}`);
  }
  return readJson(response, action);
}

function firstNumber(value, fields) {
  for (const field of fields) {
    const raw = value?.[field];
    if (raw === undefined || raw === null || raw === "") continue;
    const number = Number(raw);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function parseTimestamp(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" || /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    return number < 1e12 ? Math.round(number * 1000) : Math.round(number);
  }
  const parsed = Date.parse(String(value).replace(/^(\d{4}-\d\d-\d\d)\s+/, "$1T"));
  return Number.isFinite(parsed) ? parsed : null;
}

function firstTimestamp(value, fields) {
  for (const field of fields) {
    const parsed = parseTimestamp(value?.[field]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function firstText(value, fields) {
  for (const field of fields) {
    const text = value?.[field];
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  return "";
}

function extractAccounts(payload) {
  const candidates = [
    payload?.data?.Response?.Data?.Accounts,
    payload?.data?.data?.Response?.Data?.Accounts,
    payload?.data?.accounts,
    payload?.data?.data?.accounts,
    payload?.Response?.Data?.Accounts,
  ];
  return candidates.find(Array.isArray) ?? [];
}

function extractSegments(accounts) {
  return accounts.flatMap((account) => {
    const details = Array.isArray(account?.SlicePeriodUsageDetails) && account.SlicePeriodUsageDetails.length
      ? account.SlicePeriodUsageDetails.map((detail) => ({ ...account, ...detail }))
      : [account];
    return details.map((item) => {
      const remaining = firstNumber(item, REMAINING_FIELDS);
      if (remaining === null) return null;
      const total = firstNumber(item, TOTAL_FIELDS);
      return {
        remaining,
        total: total === null ? remaining : Math.max(total, remaining),
        expiresAt: firstTimestamp(item, EXPIRY_FIELDS),
        source: firstText(item, LABEL_FIELDS) || "积分",
        packageCode: item?.PackageCode ? String(item.PackageCode) : "",
      };
    }).filter(Boolean);
  });
}

function mergeSegments(segments) {
  const merged = new Map();
  for (const segment of segments) {
    if (!segment || segment.remaining <= 0) continue;
    const key = `${segment.packageCode || segment.source}|${segment.expiresAt ?? "unknown"}`;
    const previous = merged.get(key);
    if (previous) {
      previous.remaining += segment.remaining;
      previous.total += segment.total;
    } else merged.set(key, { ...segment });
  }
  return [...merged.values()]
    .map((s) => ({ ...s, remaining: Number(s.remaining.toFixed(2)), total: Number(s.total.toFixed(2)) }))
    .sort((a, b) => {
      if (a.expiresAt === null && b.expiresAt !== null) return 1;
      if (a.expiresAt !== null && b.expiresAt === null) return -1;
      return (a.expiresAt || 0) - (b.expiresAt || 0);
    });
}

const pad2 = (value) => String(value).padStart(2, "0");
const formatLocal = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

async function queryPersonalCredits(acc, host) {
  const now = new Date();
  const end = new Date(now);
  end.setFullYear(end.getFullYear() + 101);
  const payload = await request(`${host}/v2/billing/meter/get-user-resource`, acc, {
    action: "积分接口",
    host,
    body: {
      PageNumber: 1,
      PageSize: 100,
      ProductCode: "p_tcaca",
      Status: [0, 3],
      PackageEndTimeRangeBegin: formatLocal(now),
      PackageEndTimeRangeEnd: formatLocal(end),
    },
  });
  const accounts = extractAccounts(payload);
  let credits = 0;
  for (const account of accounts) {
    const remaining = firstNumber(account, ["CycleCapacityRemainPrecise", "CycleCapacityRemain", "CapacityRemainPrecise", "CapacityRemain"]);
    if (remaining !== null) credits += remaining;
  }
  const segments = mergeSegments(extractSegments(accounts));
  const total = Number(segments.reduce((sum, s) => sum + (s.total || 0), 0).toFixed(2));
  return {
    unlimited: false,
    credits: Number(credits.toFixed(2)),
    total: total > 0 ? total : (payload?.data?.Response?.Data?.TotalDosage ?? null),
    segments,
    cycleResetTime: null,
  };
}

async function resolveEnterpriseId(acc, host) {
  if (!acc?.account?.userId) return "";
  const payload = await request(`${host}/console/accounts`, acc, { method: "GET", action: "企业账号接口", host, timeoutMs: 8_000 });
  const first = Array.isArray(payload?.data?.accounts) ? payload.data.accounts[0] : undefined;
  return typeof first?.enterpriseId === "string" ? first.enterpriseId.trim() : "";
}

async function queryEnterpriseCredits(acc, host, enterpriseId) {
  const payload = await request(`${host}/v2/billing/meter/get-enterprise-user-usage`, acc, { action: "企业积分接口", host, enterpriseId });
  const candidates = [payload?.data, payload?.data?.data, payload?.data?.Response?.Data, payload];
  const data = candidates.find((v) => v && typeof v === "object" && ("limitNum" in v || "LimitNum" in v));
  const limitNum = Number(data?.limitNum ?? data?.LimitNum);
  if (!data || !Number.isFinite(limitNum)) throw new BillingError("企业积分接口返回数据无法解析");
  const reset = firstTimestamp(data, ["cycleResetTime", "CycleResetTime", "CycleResetTimeMs"]);
  if (limitNum === -1) return { unlimited: true, credits: null, total: null, segments: [], cycleResetTime: reset };
  const used = Number(data.credit ?? data.Credit);
  const credits = Math.max(0, limitNum - (Number.isFinite(used) ? used : 0));
  return {
    unlimited: false,
    credits: Number(credits.toFixed(2)),
    total: Number(limitNum.toFixed(2)),
    segments: [{ remaining: Number(credits.toFixed(2)), total: limitNum, expiresAt: reset, source: "企业配额", packageCode: "" }],
    cycleResetTime: reset,
  };
}

async function queryTodayUsage(acc, host) {
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  let count = 0;
  let used = 0;
  let fetched = 0;
  let expectedTotal = null;
  for (let pageNum = 1; pageNum <= MAX_USAGE_PAGES; pageNum += 1) {
    const payload = await request(`${host}/billing/meter/get-user-request-usage`, acc, {
      action: "今日请求量接口",
      host,
      timeoutMs: 8_000,
      body: { startTime: formatLocal(start), endTime: formatLocal(now), pageNum, pageSize: PAGE_SIZE },
    });
    const data = payload?.data;
    const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.rows) ? data.rows : [];
    if (expectedTotal === null) expectedTotal = Number.isSafeInteger(Number(data?.total)) ? Number(data.total) : rows.length;
    if (!rows.length) break;
    for (const row of rows) {
      const credit = Number(row?.credit ?? row?.Credit ?? 0);
      if (!Number.isFinite(credit) || credit < 0) continue;
      count += 1;
      used += credit;
    }
    fetched += rows.length;
    if (fetched >= expectedTotal || rows.length < PAGE_SIZE) break;
  }
  return { count, used: Number(used.toFixed(2)) };
}

async function retry(task, attempts = 2) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
  throw lastError;
}

export async function fetchCredits(acc) {
  const host = billingHost(acc);
  const account = acc?.account ?? {};
  let result;
  let creditError = null;
  try {
    const enterpriseId = String(account.enterpriseId ?? "").trim();
    const isEnterprise = enterpriseId || ENTERPRISE_EDITIONS.has(String(account.type ?? "").toLowerCase());
    if (isEnterprise) {
      const resolved = enterpriseId || await retry(() => resolveEnterpriseId(acc, host));
      if (!resolved) throw new BillingError("企业账号缺少 enterpriseId");
      result = await retry(() => queryEnterpriseCredits(acc, host, resolved));
    } else {
      result = await retry(() => queryPersonalCredits(acc, host));
    }
  } catch (error) {
    creditError = error.message;
    result = { unlimited: false, credits: null, total: null, segments: [], cycleResetTime: null };
  }
  let todayUsage = null;
  let todayUsageError = null;
  try {
    todayUsage = await retry(() => queryTodayUsage(acc, host));
  } catch (error) {
    todayUsageError = error.message;
  }
  return { ...result, creditError, todayUsage, todayUsageError };
}

export async function fetchCheckinStatus(acc) {
  const host = billingHost(acc);
  const payload = await request(`${host}/v2/billing/meter/checkin-status`, acc, { action: "签到状态接口", host });
  const data = payload?.data ?? {};
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  return {
    active: data.active === true,
    todayChecked: data.today_checked_in === true,
    streak: num(data.streak_days),
    dailyCredit: num(data.daily_credit),
    todayCredit: num(data.today_credit),
    nextStreakDay: num(data.next_streak_day),
    streakBonusDays: num(data.streak_bonus_days),
    streakBonusCredit: num(data.streak_bonus_credit),
    weekDays: num(data.week_checkin_days),
    weekProgress: Array.isArray(data.week_progress) ? data.week_progress.map(Boolean) : [],
    totalCredits: num(data.total_credits),
    activityName: typeof data.activity_name === "string" ? data.activity_name : "",
  };
}

export async function claimCheckin(acc) {
  const host = billingHost(acc);
  let payload;
  try {
    payload = await request(`${host}/v2/billing/meter/daily-checkin`, acc, { action: "签到接口", host, timeoutMs: 20_000 });
  } catch (error) {
    // 10001 =「今天已签到，请明天再来」，属于幂等信号
    if (Number(error.bizCode) === ALREADY_CHECKED || String(error.message).includes("今天已签到")) {
      return { credit: 0, streak: null, alreadyChecked: true };
    }
    throw error;
  }
  const data = payload?.data ?? {};
  const credit = Number.isFinite(Number(data.credit)) ? Number(data.credit) : 0;
  return {
    credit,
    streak: Number.isFinite(Number(data.streak_days)) ? Number(data.streak_days) : null,
    isStreakDay: data.is_streak_day === true,
    alreadyChecked: credit === 0,
  };
}
