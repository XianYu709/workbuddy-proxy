import { randomId } from "./util.js";
import { accountIdOf, accountLabelOf, createLoginState, jwtExpiry, needsRefresh, refreshAuth, waitForLogin } from "./upstream/auth.js";
import { fetchModels } from "./upstream/models.js";
import { claimCheckin, fetchCheckinStatus, fetchCredits } from "./upstream/credits.js";

const MODEL_CACHE_MS = 10 * 60_000;
const BACKGROUND_REFRESH_MS = 10 * 60_000;
const MAX_PENDING_LOGINS = 3;

export function createAccountService(store) {
  const refreshing = new Map();
  const modelCache = new Map();
  const loginTasks = new Map();

  const list = () => store.state.accounts;
  const get = (id) => list().find((acc) => acc.id === id);

  function currentAccount() {
    return get(store.state.settings.currentAccountId) ?? list()[0];
  }

  /** Key 未指定账号时跟随“当前账号” */
  function resolveForKey(key) {
    return key?.accountId ? get(key.accountId) : currentAccount();
  }

  async function ensureFresh(acc, force = false) {
    if (!force && !needsRefresh(acc.auth)) return acc;
    let pending = refreshing.get(acc.id);
    if (!pending) {
      pending = (async () => {
        try {
          acc.auth = await refreshAuth(acc);
          acc.status = "ok";
          delete acc.lastError;
          acc.updatedAt = Date.now();
          store.save();
          return acc;
        } catch (error) {
          // 网络问题不算失效；业务拒绝（刷新令牌过期等）才标记为需要重新登录
          if (!error.network) {
            acc.status = "expired";
            acc.lastError = error.message;
            store.save();
          }
          throw error;
        }
      })().finally(() => refreshing.delete(acc.id));
      refreshing.set(acc.id, pending);
    }
    return pending;
  }

  /** 上游返回 401 时强制刷新一次令牌再重试 */
  async function withAuthRetry(acc, task) {
    await ensureFresh(acc);
    try {
      return await task();
    } catch (error) {
      if (error?.status !== 401) throw error;
      await ensureFresh(acc, true);
      return task();
    }
  }

  async function getModels(acc, { refresh = false } = {}) {
    const cached = modelCache.get(acc.id);
    if (!refresh && cached && Date.now() - cached.at < MODEL_CACHE_MS) return cached.models;
    const models = await withAuthRetry(acc, () => fetchModels(acc));
    modelCache.set(acc.id, { at: Date.now(), models });
    return models;
  }

  function upsertAccount({ auth, account }) {
    const id = accountIdOf({ auth, account });
    const label = accountLabelOf({ auth, account });
    const now = Date.now();
    let acc = get(id);
    if (acc) {
      acc.auth = auth;
      acc.account = { ...acc.account, ...account };
      acc.label = label;
      acc.status = "ok";
      delete acc.lastError;
      acc.updatedAt = now;
    } else {
      acc = { id, label, remark: "", auth, account, status: "ok", createdAt: now, updatedAt: now };
      list().push(acc);
    }
    if (!get(store.state.settings.currentAccountId)) store.state.settings.currentAccountId = id;
    modelCache.delete(id);
    store.save();
    return acc;
  }

  async function startLogin() {
    const pending = [...loginTasks.values()].filter((task) => task.status === "pending");
    for (const task of pending.slice(0, Math.max(0, pending.length - MAX_PENDING_LOGINS + 1))) task.controller.abort();

    const controller = new AbortController();
    const { state, authUrl } = await createLoginState(controller.signal);
    const task = { id: randomId(12), status: "pending", authUrl, createdAt: Date.now(), controller };
    loginTasks.set(task.id, task);

    (async () => {
      try {
        const session = await waitForLogin(state, controller.signal);
        const acc = upsertAccount(session);
        task.status = "success";
        task.accountId = acc.id;
        refreshCredits(acc).catch(() => {});
      } catch (error) {
        task.status = controller.signal.aborted ? "cancelled" : "error";
        task.error = controller.signal.aborted ? "已取消" : error.message;
      } finally {
        setTimeout(() => loginTasks.delete(task.id), 10 * 60_000).unref();
      }
    })();
    return { id: task.id, authUrl };
  }

  function loginStatus(id) {
    const task = loginTasks.get(id);
    if (!task) return null;
    return { id: task.id, status: task.status, error: task.error, accountId: task.accountId };
  }

  function cancelLogin(id) {
    const task = loginTasks.get(id);
    if (task?.status === "pending") task.controller.abort();
  }

  async function refreshCredits(acc) {
    await ensureFresh(acc);
    const [credits, checkin] = await Promise.allSettled([fetchCredits(acc), fetchCheckinStatus(acc)]);
    const now = Date.now();
    acc.credits = credits.status === "fulfilled"
      ? { ...credits.value, fetchedAt: now }
      : { ...(acc.credits ?? {}), creditError: credits.reason?.message ?? String(credits.reason), fetchedAt: now };
    acc.checkin = checkin.status === "fulfilled"
      ? { ...checkin.value, fetchedAt: now }
      : { ...(acc.checkin ?? {}), error: checkin.reason?.message ?? String(checkin.reason), fetchedAt: now };
    store.save();
    return acc;
  }

  async function checkin(acc) {
    await ensureFresh(acc);
    const result = await claimCheckin(acc);
    await refreshCredits(acc).catch(() => {});
    return result;
  }

  function remove(id) {
    const index = list().findIndex((acc) => acc.id === id);
    if (index < 0) return false;
    list().splice(index, 1);
    for (const key of store.state.keys) if (key.accountId === id) key.accountId = null;
    if (store.state.settings.currentAccountId === id) store.state.settings.currentAccountId = list()[0]?.id ?? null;
    modelCache.delete(id);
    store.save();
    return true;
  }

  function noteIssue(acc, error) {
    acc.lastIssue = { kind: error.kind, code: error.code, message: error.message, resetAt: error.resetAt, at: Date.now() };
    store.saveSoon();
  }

  function clearIssue(acc) {
    if (!acc.lastIssue) return;
    delete acc.lastIssue;
    store.saveSoon();
  }

  function publicAccount(acc) {
    return {
      id: acc.id,
      label: acc.label,
      remark: acc.remark ?? "",
      account: acc.account ?? {},
      status: acc.status ?? "ok",
      lastError: acc.lastError,
      lastIssue: acc.lastIssue,
      createdAt: acc.createdAt,
      updatedAt: acc.updatedAt,
      tokenExpiresAt: Number(acc.auth?.expiresAt) || jwtExpiry(acc.auth?.accessToken) || null,
      refreshExpiresAt: Number(acc.auth?.refreshExpiresAt) || null,
      credits: acc.credits ?? null,
      checkin: acc.checkin ?? null,
      isCurrent: currentAccount()?.id === acc.id,
    };
  }

  // 后台定期续期：保持令牌有效，避免长时间不用后刷新令牌也过期
  const timer = setInterval(() => {
    for (const acc of list()) {
      if (acc.status === "expired" || !needsRefresh(acc.auth, 15 * 60_000)) continue;
      ensureFresh(acc, true).catch((error) => console.warn(`[accounts] ${acc.label} 续期失败：${error.message}`));
    }
  }, BACKGROUND_REFRESH_MS);
  timer.unref();

  return {
    list,
    get,
    currentAccount,
    resolveForKey,
    ensureFresh,
    withAuthRetry,
    getModels,
    startLogin,
    loginStatus,
    cancelLogin,
    refreshCredits,
    checkin,
    remove,
    noteIssue,
    clearIssue,
    publicAccount,
    dispose() {
      clearInterval(timer);
      for (const task of loginTasks.values()) task.controller.abort();
    },
  };
}
