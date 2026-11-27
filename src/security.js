import crypto from "node:crypto";

const SCRYPT = { N: 16384, r: 8, p: 1 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, SCRYPT);
  return { algo: "scrypt", salt: salt.toString("base64"), hash: hash.toString("base64") };
}

export function verifyPassword(password, record) {
  if (!record?.salt || !record?.hash || typeof password !== "string") return false;
  const expected = Buffer.from(record.hash, "base64");
  const actual = crypto.scryptSync(password, Buffer.from(record.salt, "base64"), expected.length, SCRYPT);
  return crypto.timingSafeEqual(actual, expected);
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

/** 本地 API Key：sk-wb- + 192 bit 随机数，服务端只保存 SHA-256 */
export const generateApiKey = () => `sk-wb-${crypto.randomBytes(24).toString("base64url")}`;

export function generateSetupCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** 管理页会话：仅存于内存，服务重启即失效 */
export function createSessions(ttlMs = 12 * 3600_000) {
  const sessions = new Map();
  return {
    ttlMs,
    create() {
      const token = crypto.randomBytes(32).toString("base64url");
      sessions.set(sha256(token), Date.now() + ttlMs);
      return token;
    },
    valid(token) {
      if (!token) return false;
      const key = sha256(token);
      const expiresAt = sessions.get(key);
      if (!expiresAt) return false;
      if (expiresAt < Date.now()) {
        sessions.delete(key);
        return false;
      }
      return true;
    },
    revoke(token) {
      if (token) sessions.delete(sha256(token));
    },
    clear() {
      sessions.clear();
    },
  };
}

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    try {
      out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    } catch { /* 忽略畸形 Cookie */ }
  }
  return out;
}

/** 登录失败退避：连续失败 5 次后按指数退避锁定 */
export function createBackoff({ freeAttempts = 5, baseMs = 2000, maxMs = 10 * 60_000 } = {}) {
  let failures = 0;
  let lockedUntil = 0;
  return {
    remainingMs() {
      return Math.max(0, lockedUntil - Date.now());
    },
    fail() {
      failures += 1;
      if (failures >= freeAttempts) lockedUntil = Date.now() + Math.min(maxMs, baseMs * 2 ** (failures - freeAttempts));
    },
    success() {
      failures = 0;
      lockedUntil = 0;
    },
  };
}

export const allowedHosts = (port) => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
export const allowedOrigins = (port) => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
