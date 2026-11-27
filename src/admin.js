import { HttpError, randomId, readJsonBody, sendJson } from "./util.js";
import {
  allowedOrigins,
  createBackoff,
  createSessions,
  generateApiKey,
  hashPassword,
  parseCookies,
  safeEqual,
  sha256,
  verifyPassword,
} from "./security.js";

const COOKIE_NAME = "wbp_session";
const MAX_ADMIN_BODY = 256 * 1024;
const WRITE_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

function cookieHeader(token, maxAgeSec) {
  const value = token ? encodeURIComponent(token) : "";
  return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

function publicKey(item) {
  return {
    id: item.id,
    name: item.name,
    prefix: item.prefix,
    suffix: item.suffix,
    enabled: item.enabled !== false,
    accountId: item.accountId ?? null,
    fallbackModel: item.fallbackModel ?? "",
    requestCount: item.requestCount ?? 0,
    lastUsedAt: item.lastUsedAt ?? null,
    createdAt: item.createdAt,
  };
}

function matchPath(pathname, pattern) {
  const pParts = pathname.split("/");
  const tParts = pattern.split("/");
  if (pParts.length !== tParts.length) return null;
  const params = {};
  for (let i = 0; i < tParts.length; i += 1) {
    if (tParts[i].startsWith(":")) {
      try {
        params[tParts[i].slice(1)] = decodeURIComponent(pParts[i]);
      } catch {
        return null;
      }
    } else if (tParts[i] !== pParts[i]) {
      return null;
    }
  }
  return params;
}

export function createAdmin({ config, store, accounts, logs, setupCode, guard }) {
  const sessions = createSessions();
  const authBackoff = createBackoff();

  function sessionToken(req) {
    return parseCookies(req.headers.cookie)[COOKIE_NAME] || "";
  }

  function isAuthenticated(req) {
    return Boolean(store.state.admin) && sessions.valid(sessionToken(req));
  }

  /** 防 CSRF：校验 Origin 白名单 + 写操作要求自定义请求头 */
  function assertCsrf(req) {
    const origins = allowedOrigins(config.port);
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(origin)) {
      throw new HttpError(403, "拒绝来自非本机来源的请求");
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      throw new HttpError(403, "拒绝跨站请求");
    }
    if (WRITE_METHODS.has(req.method)) {
      if (!origin && req.headers["x-wbp-csrf"] !== "1") {
        throw new HttpError(403, "缺少安全校验请求头");
      }
      if (origin && req.headers["x-wbp-csrf"] !== "1") {
        throw new HttpError(403, "缺少安全校验请求头");
      }
    }
  }

  function assertAuth(req) {
    if (!store.state.admin) throw new HttpError(401, "尚未初始化管理员密码");
    if (!isAuthenticated(req)) throw new HttpError(401, "请先登录管理后台");
  }

  function assertBackoff() {
    const wait = authBackoff.remainingMs();
    if (wait > 0) {
      throw new HttpError(429, `尝试次数过多，请 ${Math.ceil(wait / 1000)} 秒后再试`);
    }
  }

  function overviewPayload() {
    const base = `http://${config.host}:${config.port}`;
    return {
      settings: {
        currentAccountId: accounts.currentAccount()?.id ?? null,
        lowCreditThreshold: store.state.settings.lowCreditThreshold ?? 50,
      },
      accounts: accounts.list().map(accounts.publicAccount),
      keys: store.state.keys.map(publicKey),
      logs: logs.list(),
      upstream: guard?.snapshot() ?? null,
      endpoints: {
        base,
        openai: `${base}/v1`,
        anthropic: `${base}`,
        anthropicPrefixed: `${base}/anthropic`,
      },
    };
  }

  function requireAccount(id) {
    const acc = accounts.get(id);
    if (!acc) throw new HttpError(404, "未找到该账号");
    return acc;
  }

  function requireKey(id) {
    const key = store.state.keys.find((item) => item.id === id);
    if (!key) throw new HttpError(404, "未找到该 API Key");
    return key;
  }

  async function route(req, res, url) {
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method;

    /* ---------- 认证与初始化（免登录） ---------- */
    if (pathname === "/admin/api/auth/status" && method === "GET") {
      sendJson(res, 200, {
        initialized: Boolean(store.state.admin),
        authenticated: isAuthenticated(req),
        host: config.host,
        port: config.port,
      });
      return;
    }

    if (pathname === "/admin/api/auth/setup" && method === "POST") {
      if (store.state.admin) throw new HttpError(409, "管理员密码已初始化，请直接登录");
      assertBackoff();
      const body = await readJsonBody(req, MAX_ADMIN_BODY);
      const code = String(body.setupCode ?? "").trim().toUpperCase();
      const password = String(body.password ?? "");
      if (!setupCode || !safeEqual(code, setupCode)) {
        authBackoff.fail();
        throw new HttpError(403, "初始化码不正确，请查看启动终端中的输出");
      }
      if (password.length < 8 || password.length > 128) {
        throw new HttpError(400, "管理员密码长度需在 8 到 128 个字符之间");
      }
      store.state.admin = { ...hashPassword(password), createdAt: Date.now() };
      await store.save();
      authBackoff.success();
      const token = sessions.create();
      sendJson(res, 200, { ok: true }, { "set-cookie": cookieHeader(token, Math.floor(sessions.ttlMs / 1000)) });
      return;
    }

    if (pathname === "/admin/api/auth/login" && method === "POST") {
      if (!store.state.admin) throw new HttpError(400, "请先初始化管理员密码");
      assertBackoff();
      const body = await readJsonBody(req, MAX_ADMIN_BODY);
      const password = String(body.password ?? "");
      if (!verifyPassword(password, store.state.admin)) {
        authBackoff.fail();
        throw new HttpError(401, "密码不正确");
      }
      authBackoff.success();
      const token = sessions.create();
      sendJson(res, 200, { ok: true }, { "set-cookie": cookieHeader(token, Math.floor(sessions.ttlMs / 1000)) });
      return;
    }

    if (pathname === "/admin/api/auth/logout" && method === "POST") {
      sessions.revoke(sessionToken(req));
      sendJson(res, 200, { ok: true }, { "set-cookie": cookieHeader("", 0) });
      return;
    }

    /* ---------- 以下均需管理员会话 ---------- */
    assertAuth(req);

    if (pathname === "/admin/api/auth/password" && method === "POST") {
      const body = await readJsonBody(req, MAX_ADMIN_BODY);
      const currentPassword = String(body.currentPassword ?? "");
      const newPassword = String(body.newPassword ?? "");
      if (!verifyPassword(currentPassword, store.state.admin)) {
        throw new HttpError(401, "当前密码不正确");
      }
      if (newPassword.length < 8 || newPassword.length > 128) {
        throw new HttpError(400, "新密码长度需在 8 到 128 个字符之间");
      }
      store.state.admin = { ...hashPassword(newPassword), updatedAt: Date.now() };
      await store.save();
      sessions.clear();
      const token = sessions.create();
      sendJson(res, 200, { ok: true }, { "set-cookie": cookieHeader(token, Math.floor(sessions.ttlMs / 1000)) });
      return;
    }

    if (pathname === "/admin/api/overview" && method === "GET") {
      sendJson(res, 200, overviewPayload());
      return;
    }

    if (pathname === "/admin/api/settings" && method === "PATCH") {
      const body = await readJsonBody(req, MAX_ADMIN_BODY);
      if ("currentAccountId" in body) {
        const id = body.currentAccountId ? String(body.currentAccountId) : null;
        if (id && !accounts.get(id)) throw new HttpError(404, "指定的账号不存在");
        store.state.settings.currentAccountId = id;
      }
      if ("lowCreditThreshold" in body) {
        const num = Number(body.lowCreditThreshold);
        if (!Number.isFinite(num) || num < 0 || num > 1_000_000) throw new HttpError(400, "低积分阈值无效");
        store.state.settings.lowCreditThreshold = Math.round(num);
      }
      await store.save();
      sendJson(res, 200, { settings: store.state.settings });
      return;
    }

    if (pathname === "/admin/api/logs" && method === "GET") {
      sendJson(res, 200, { logs: logs.list() });
      return;
    }

    /* ---------- 上游兼容性检测与熔断控制 ---------- */
    if (pathname === "/admin/api/upstream/check" && method === "POST") {
      const upstream = await guard.check();
      sendJson(res, 200, { upstream });
      return;
    }

    if (pathname === "/admin/api/upstream/bypass" && method === "POST") {
      const upstream = guard.bypass();
      sendJson(res, 200, { upstream });
      return;
    }

    if (pathname === "/admin/api/upstream/pause" && method === "POST") {
      const upstream = guard.pause();
      sendJson(res, 200, { upstream });
      return;
    }

    /* ---------- 账号管理 ---------- */
    if (pathname === "/admin/api/accounts/login/start" && method === "POST") {
      const task = await accounts.startLogin();
      sendJson(res, 200, task);
      return;
    }

    let params;
    if ((params = matchPath(pathname, "/admin/api/accounts/login/:taskId")) && method === "GET") {
      const status = accounts.loginStatus(params.taskId);
      if (!status) throw new HttpError(404, "登录任务不存在或已过期");
      sendJson(res, 200, status);
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/login/:taskId/cancel")) && method === "POST") {
      accounts.cancelLogin(params.taskId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/admin/api/accounts/refresh-all-credits" && method === "POST") {
      const targets = accounts.list().filter((acc) => acc.status !== "expired");
      await Promise.allSettled(targets.map((acc) => accounts.refreshCredits(acc)));
      sendJson(res, 200, { accounts: accounts.list().map(accounts.publicAccount) });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/:id")) && method === "PATCH") {
      const acc = requireAccount(params.id);
      const body = await readJsonBody(req, MAX_ADMIN_BODY);
      if (typeof body.remark === "string") acc.remark = body.remark.trim().slice(0, 80);
      acc.updatedAt = Date.now();
      await store.save();
      sendJson(res, 200, { account: accounts.publicAccount(acc) });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/:id")) && method === "DELETE") {
      if (!accounts.remove(params.id)) throw new HttpError(404, "未找到该账号");
      sendJson(res, 200, { ok: true });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/:id/select")) && method === "POST") {
      const acc = requireAccount(params.id);
      store.state.settings.currentAccountId = acc.id;
      await store.save();
      sendJson(res, 200, { currentAccountId: acc.id });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/:id/refresh-token")) && method === "POST") {
      const acc = requireAccount(params.id);
      await accounts.ensureFresh(acc, true);
      sendJson(res, 200, { account: accounts.publicAccount(acc) });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/:id/refresh-credits")) && method === "POST") {
      const acc = requireAccount(params.id);
      await accounts.refreshCredits(acc);
      sendJson(res, 200, { account: accounts.publicAccount(acc) });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/:id/checkin")) && method === "POST") {
      const acc = requireAccount(params.id);
      const result = await accounts.checkin(acc);
      sendJson(res, 200, { result, account: accounts.publicAccount(acc) });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/accounts/:id/models")) && method === "GET") {
      const acc = requireAccount(params.id);
      const refresh = url.searchParams.get("refresh") === "1";
      const models = await accounts.getModels(acc, { refresh });
      sendJson(res, 200, { models });
      return;
    }

    /* ---------- 本地 API Key 管理 ---------- */
    if (pathname === "/admin/api/keys" && method === "POST") {
      const body = await readJsonBody(req, MAX_ADMIN_BODY);
      const name = String(body.name ?? "").trim().slice(0, 60);
      if (!name) throw new HttpError(400, "请填写 API Key 名称");
      const accountId = body.accountId ? String(body.accountId) : null;
      if (accountId && !accounts.get(accountId)) throw new HttpError(404, "绑定的账号不存在");
      const fallbackModel = typeof body.fallbackModel === "string" ? body.fallbackModel.trim().slice(0, 80) : "";

      const secret = generateApiKey();
      const entry = {
        id: randomId(9),
        name,
        prefix: secret.slice(0, 10),
        suffix: secret.slice(-4),
        hash: sha256(secret),
        enabled: true,
        accountId,
        fallbackModel,
        requestCount: 0,
        lastUsedAt: null,
        createdAt: Date.now(),
      };
      store.state.keys.push(entry);
      await store.save();
      sendJson(res, 201, { key: publicKey(entry), secret });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/keys/:id")) && method === "PATCH") {
      const key = requireKey(params.id);
      const body = await readJsonBody(req, MAX_ADMIN_BODY);
      if (typeof body.name === "string") {
        const trimmed = body.name.trim().slice(0, 60);
        if (!trimmed) throw new HttpError(400, "名称不能为空");
        key.name = trimmed;
      }
      if (typeof body.enabled === "boolean") key.enabled = body.enabled;
      if ("accountId" in body) {
        const accountId = body.accountId ? String(body.accountId) : null;
        if (accountId && !accounts.get(accountId)) throw new HttpError(404, "绑定的账号不存在");
        key.accountId = accountId;
      }
      if (typeof body.fallbackModel === "string") key.fallbackModel = body.fallbackModel.trim().slice(0, 80);
      await store.save();
      sendJson(res, 200, { key: publicKey(key) });
      return;
    }

    if ((params = matchPath(pathname, "/admin/api/keys/:id")) && method === "DELETE") {
      const index = store.state.keys.findIndex((item) => item.id === params.id);
      if (index < 0) throw new HttpError(404, "未找到该 API Key");
      store.state.keys.splice(index, 1);
      await store.save();
      sendJson(res, 200, { ok: true });
      return;
    }

    throw new HttpError(404, "管理接口不存在");
  }

  return {
    async handle(req, res, url) {
      if (!url.pathname.startsWith("/admin/api/")) return false;
      try {
        assertCsrf(req);
        await route(req, res, url);
      } catch (error) {
        const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
        if (status >= 500 && !(error instanceof HttpError)) console.error("[admin]", error);
        sendJson(res, status, { error: error.message || "管理接口内部错误" });
      }
      return true;
    },
  };
}
