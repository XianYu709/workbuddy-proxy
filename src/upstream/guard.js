import { CLIENT_VERSION } from "./common.js";
import { createLoginState } from "./auth.js";
import { fetchModels } from "./models.js";

const PACKAGE_NAME = "@tencent-ai/codebuddy-code";
const REGISTRY_URLS = [
  `https://registry.npmmirror.com/${PACKAGE_NAME}/latest`,
  `https://registry.npmjs.org/${PACKAGE_NAME}/latest`,
];

export function parseSemver(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), raw: value.trim() };
}

/**
 * 宽松模式版本对比：
 * - 主版本 / 次版本升级（如 2.177.x → 2.178.0）→ paused
 * - 补丁版本升级（如 2.177.1 → 2.177.2）→ warn（仅提醒，不暂停）
 * - 一致或更低 → ok
 */
export function compareVersionsLenient(localStr, remoteStr) {
  const local = parseSemver(localStr);
  const remote = parseSemver(remoteStr);
  if (!local || !remote) {
    return {
      level: "warn",
      summary: `无法解析版本号（本地 ${localStr}，远端 ${remoteStr}）`,
    };
  }
  if (remote.major > local.major || (remote.major === local.major && remote.minor > local.minor)) {
    return {
      level: "paused",
      summary: `官方客户端发布了次版本/大版本更新（${localStr} → ${remoteStr}），接口或请求头可能已变更`,
    };
  }
  if (remote.major === local.major && remote.minor === local.minor && remote.patch > local.patch) {
    return {
      level: "warn",
      summary: `官方客户端发布了补丁更新（${localStr} → ${remoteStr}），宽松模式下继续运行，建议关注变更`,
    };
  }
  return {
    level: "ok",
    summary: `客户端版本匹配（本地 ${localStr}，远端 ${remoteStr}）`,
  };
}

async function fetchLatestCliVersion() {
  const errors = [];
  for (const url of REGISTRY_URLS) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        errors.push(`${new URL(url).host}: HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      if (typeof data?.version === "string" && data.version.trim()) {
        return { version: data.version.trim(), source: new URL(url).host };
      }
      errors.push(`${new URL(url).host}: 响应缺少 version 字段`);
    } catch (error) {
      errors.push(`${new URL(url).host}: ${error.message}`);
    }
  }
  throw new Error(errors.join("；"));
}

export function createUpstreamGuard({ accounts, enabled = true, localVersion = CLIENT_VERSION } = {}) {
  let state = {
    enabled,
    mode: "lenient",
    status: "ok", // ok | warn | paused | bypassed
    localVersion,
    remoteVersion: null,
    checkedAt: null,
    pauseReason: null,
    bypassedAt: null,
    manualPaused: false,
    runtimeTrip: null,
    checks: [],
  };

  let running = null;

  async function runChecks() {
    if (!enabled) {
      state = {
        ...state,
        status: "ok",
        checkedAt: Date.now(),
        pauseReason: null,
        bypassedAt: null,
        manualPaused: false,
        runtimeTrip: null,
        checks: [{ id: "skipped", name: "上游兼容性检测", level: "ok", summary: "已通过配置跳过启动检测" }],
      };
      return snapshot();
    }

    const checks = [];
    let remoteVersion = null;

    // 1. 检查官方 CLI 最新版本（npm）
    try {
      const info = await fetchLatestCliVersion();
      remoteVersion = info.version;
      const cmp = compareVersionsLenient(localVersion, remoteVersion);
      checks.push({
        id: "cli_version",
        name: "官方 CLI 版本基线",
        level: cmp.level,
        localVersion,
        remoteVersion,
        summary: cmp.summary,
        detail: `来源：${info.source}（包名 ${PACKAGE_NAME}）`,
      });
    } catch (error) {
      checks.push({
        id: "cli_version",
        name: "官方 CLI 版本基线",
        level: "warn",
        localVersion,
        remoteVersion: null,
        summary: "无法获取官方 CLI 最新版本，宽松模式下仅依据上游接口契约判断",
        detail: error.message,
      });
    }

    // 2. 检查上游登录接口契约（免账号、不耗积分）
    try {
      const login = await createLoginState();
      checks.push({
        id: "auth_contract",
        name: "登录接口契约 (/v2/plugin/auth/state)",
        level: "ok",
        summary: "响应结构正常，已返回有效 state 与 HTTPS 登录地址",
        detail: `登录域：${new URL(login.authUrl).origin}`,
      });
    } catch (error) {
      checks.push({
        id: "auth_contract",
        name: "登录接口契约 (/v2/plugin/auth/state)",
        level: "paused",
        summary: "登录接口探测失败，上游认证协议或地址可能已变更",
        detail: error.message,
      });
    }

    // 3. 若已有可用账号，只读检查模型目录契约（/v3/config，不耗积分）
    const current = accounts?.currentAccount?.();
    if (!current || current.status === "expired") {
      checks.push({
        id: "config_contract",
        name: "模型配置接口契约 (/v3/config)",
        level: "skipped",
        summary: current ? "当前账号令牌已过期，跳过模型配置接口检查" : "尚未绑定账号，跳过模型配置接口检查",
      });
    } else {
      try {
        const models = await accounts.withAuthRetry(current, () => fetchModels(current));
        checks.push({
          id: "config_contract",
          name: "模型配置接口契约 (/v3/config)",
          level: "ok",
          summary: `接口响应正常，共解析到 ${models.length} 个 CLI 可用模型`,
          detail: `示例：${models.slice(0, 4).map((m) => m.id).join(", ")}`,
        });
      } catch (error) {
        const isTokenIssue = error?.kind === "auth" || (error?.name === "AuthError" && !error.network);
        checks.push({
          id: "config_contract",
          name: "模型配置接口契约 (/v3/config)",
          level: isTokenIssue ? "warn" : "paused",
          summary: isTokenIssue
            ? "当前账号令牌失效或无权限（非上游接口更新），请重新登录"
            : "模型配置接口返回异常或结构变化，上游可能已更新",
          detail: error.message,
        });
      }
    }

    const pausedItems = checks.filter((c) => c.level === "paused");
    const warnItems = checks.filter((c) => c.level === "warn");
    const status = pausedItems.length > 0 ? "paused" : warnItems.length > 0 ? "warn" : "ok";

    state = {
      enabled,
      mode: "lenient",
      status,
      localVersion,
      remoteVersion,
      checkedAt: Date.now(),
      pauseReason: pausedItems.length > 0 ? pausedItems.map((c) => c.summary).join("；") : null,
      bypassedAt: null,
      manualPaused: false,
      runtimeTrip: null,
      checks,
    };
    return snapshot();
  }

  async function check() {
    if (!running) {
      running = runChecks().finally(() => {
        running = null;
      });
    }
    return running;
  }

  function isPaused() {
    return state.status === "paused";
  }

  function bypass() {
    if (state.status !== "paused") return snapshot();
    state = { ...state, status: "bypassed", bypassedAt: Date.now(), manualPaused: false };
    return snapshot();
  }

  function pause(reason = "已由管理员手动暂停代理服务") {
    state = {
      ...state,
      status: "paused",
      bypassedAt: null,
      manualPaused: true,
      pauseReason: state.pauseReason || reason,
    };
    return snapshot();
  }

  /** 运行中收到 11128 渠道校验失败时立即熔断 */
  function tripRuntime(summary, detail) {
    const trip = {
      id: "runtime_channel",
      name: "运行期渠道校验",
      level: "paused",
      summary,
      detail,
      at: Date.now(),
    };
    const checks = [...state.checks.filter((c) => c.id !== "runtime_channel"), trip];
    state = {
      ...state,
      status: "paused",
      pauseReason: summary,
      bypassedAt: null,
      manualPaused: false,
      runtimeTrip: trip,
      checks,
    };
    return snapshot();
  }

  function snapshot() {
    return {
      ...state,
      paused: state.status === "paused",
      checks: state.checks.map((c) => ({ ...c })),
    };
  }

  function formatReport() {
    const icon = { ok: "✓ 正常", warn: "⚠ 提示", paused: "✖ 异常", skipped: "- 跳过" };
    const lines = [];
    lines.push("  ================ 上游兼容性自检报告（宽松模式） ================");
    lines.push(`  本地适配版本：${state.localVersion}    远端最新版本：${state.remoteVersion ?? "未获取"}`);
    for (const c of state.checks) {
      lines.push(`  [${icon[c.level] ?? c.level}] ${c.name}：${c.summary}`);
      if (c.detail) lines.push(`           详情：${c.detail}`);
    }
    if (state.status === "paused") {
      lines.push("  ----------------------------------------------------------------");
      lines.push("  [已熔断暂停] 检测到 WorkBuddy 上游更新或接口变化，已冻结所有代理接口（返回 503）");
      lines.push("  请在管理后台查看诊断详情，调试完成后点击「重新验证」或「临时手动放行」");
    } else if (state.status === "warn") {
      lines.push("  ----------------------------------------------------------------");
      lines.push("  [运行中 · 有提醒] 宽松模式下服务照常运行，可在管理后台查看提示详情");
    } else {
      lines.push("  ----------------------------------------------------------------");
      lines.push("  [检测通过] 上游版本与接口契约正常，代理服务已就绪");
    }
    lines.push("  ================================================================");
    return lines.join("\n");
  }

  return { check, isPaused, bypass, pause, tripRuntime, snapshot, formatReport };
}
