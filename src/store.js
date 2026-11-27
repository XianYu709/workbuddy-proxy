import fs from "node:fs";
import path from "node:path";

const FILE_NAME = "state.json";

const emptyState = () => ({
  version: 1,
  admin: null,
  settings: { currentAccountId: null, lowCreditThreshold: 50 },
  accounts: [],
  keys: [],
});

/**
 * 极简 JSON 持久化：内存为准，写盘时先写临时文件再原子替换。
 * 目录 0700、文件 0600，避免本机其他用户读取令牌。
 */
export function createStore(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* 非 POSIX 文件系统忽略 */ }
  const file = path.join(dir, FILE_NAME);

  let state;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const base = emptyState();
    state = { ...base, ...parsed, settings: { ...base.settings, ...parsed.settings } };
    if (!Array.isArray(state.accounts)) state.accounts = [];
    if (!Array.isArray(state.keys)) state.keys = [];
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  } catch (error) {
    if (error.code !== "ENOENT") {
      // 文件损坏时拒绝启动，避免覆盖掉用户数据
      throw new Error(`读取 ${file} 失败：${error.message}。请修复或移走该文件后重试。`);
    }
    state = emptyState();
  }

  let queue = Promise.resolve();
  let timer = null;

  function save() {
    const snapshot = JSON.stringify(state, null, 2);
    queue = queue
      .then(async () => {
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, snapshot, { mode: 0o600 });
        await fs.promises.chmod(tmp, 0o600).catch(() => {});
        await fs.promises.rename(tmp, file);
      })
      .catch((error) => console.error("[store] 保存失败：", error.message));
    return queue;
  }

  function saveSoon(ms = 3000) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      save();
    }, ms);
    timer.unref?.();
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      save();
    }
    await queue;
  }

  return {
    get state() {
      return state;
    },
    save,
    saveSoon,
    flush,
  };
}
