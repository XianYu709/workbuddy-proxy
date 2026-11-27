import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as defaultConfig } from "./config.js";
import { createStore } from "./store.js";
import { createAccountService } from "./accounts.js";
import { createUpstreamGuard } from "./upstream/guard.js";
import { createProxy } from "./proxy/index.js";
import { createAdmin } from "./admin.js";
import { allowedHosts, generateSetupCode, hashPassword } from "./security.js";
import { createLogBuffer, sendJson } from "./util.js";

const BASE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

const PAGE_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'";

export function createApp(customConfig = defaultConfig) {
  const cfg = { ...defaultConfig, ...customConfig, host: "127.0.0.1" };
  const store = createStore(cfg.dataDir);

  // 支持通过环境变量预设管理员密码（可选）；否则首次启动生成一次性初始化码
  let setupCode = null;
  if (!store.state.admin) {
    const preset = process.env.WBP_ADMIN_PASSWORD;
    if (typeof preset === "string" && preset.length >= 8) {
      store.state.admin = { ...hashPassword(preset), createdAt: Date.now() };
      store.save();
    } else {
      setupCode = generateSetupCode();
    }
  }

  const logs = createLogBuffer(200);
  const accounts = createAccountService(store);
  const guard = createUpstreamGuard({ accounts, enabled: !cfg.skipUpstreamCheck });
  const proxy = createProxy({ store, accounts, logs, guard });
  const admin = createAdmin({ config: cfg, store, accounts, logs, setupCode, guard });
  const indexHtmlPath = path.join(cfg.publicDir, "index.html");

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(BASE_SECURITY_HEADERS)) res.setHeader(k, v);

    // 防 DNS Rebinding：严格校验 Host 头
    const hostHeader = String(req.headers.host ?? "").toLowerCase();
    if (!allowedHosts(cfg.port).has(hostHeader)) {
      sendJson(res, 403, { error: "拒绝非法 Host 请求（仅允许本机访问）" });
      return;
    }

    let url;
    try {
      url = new URL(req.url ?? "/", `http://${cfg.host}:${cfg.port}`);
    } catch {
      sendJson(res, 400, { error: "请求路径无效" });
      return;
    }

    // 健康检查（不暴露敏感信息）
    if (url.pathname === "/health" && req.method === "GET") {
      const snap = guard.snapshot();
      sendJson(res, 200, {
        ok: true,
        service: "workbuddy-proxy",
        proxyPaused: guard.isPaused(),
        upstreamStatus: snap.status,
      });
      return;
    }

    // 管理 API
    if (await admin.handle(req, res, url)) return;

    // 代理 API（OpenAI / Anthropic / DeepSeek 兼容）
    if (await proxy.handle(req, res, url)) return;

    // 管理页 HTML
    if ((url.pathname === "/" || url.pathname === "/index.html") && req.method === "GET") {
      try {
        const html = fs.readFileSync(indexHtmlPath, "utf8");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": PAGE_CSP,
        });
        res.end(html);
      } catch (error) {
        sendJson(res, 500, { error: `无法加载管理页：${error.message}` });
      }
      return;
    }

    sendJson(res, 404, { error: "未找到对应路径" });
  });

  // 避免流式对话被 Node 默认 5 分钟超时强行断开
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  return {
    server,
    store,
    accounts,
    guard,
    setupCode,
    config: cfg,
    async start() {
      await guard.check();
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(cfg.port, "127.0.0.1", () => {
          server.off("error", reject);
          const addr = server.address();
          if (addr && typeof addr === "object") cfg.port = addr.port;
          resolve();
        });
      });
    },
    async close() {
      accounts.dispose();
      await new Promise((resolve) => server.close(resolve));
      await store.flush();
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = createApp();
  await app.start();
  const base = `http://${app.config.host}:${app.config.port}`;
  console.log("");
  console.log("  WorkBuddy 本地代理服务已启动（仅限本机访问）");
  console.log(`  管理后台：${base}/`);
  console.log(`  OpenAI 接口：${base}/v1`);
  console.log(`  Anthropic 接口：${base}`);
  console.log(`  数据目录：${app.config.dataDir}`);
  console.log("");
  console.log(app.guard.formatReport());
  if (app.setupCode) {
    console.log("");
    console.log("  ==========================================");
    console.log(`  首次启动初始化码：${app.setupCode}`);
    console.log("  请在管理后台输入此初始化码设置管理员密码");
    console.log("  ==========================================");
  }
  console.log("");

  const shutdown = async () => {
    console.log("\n正在关闭服务...");
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
