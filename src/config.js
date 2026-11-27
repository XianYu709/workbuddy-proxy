import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.WBP_PORT ?? 3780);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`WBP_PORT 无效：${process.env.WBP_PORT}`);
}

export const config = Object.freeze({
  // 固定只监听本机回环地址，不提供修改入口
  host: "127.0.0.1",
  port,
  rootDir,
  dataDir: path.resolve(process.env.WBP_DATA_DIR ?? path.join(rootDir, "data")),
  publicDir: path.join(rootDir, "public"),
  skipUpstreamCheck: process.env.WBP_SKIP_UPSTREAM_CHECK === "1",
});
