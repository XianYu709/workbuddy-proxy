import crypto from "node:crypto";

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    Object.assign(this, extra);
  }
}

export function sendJson(res, status, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(data);
}

export async function readJsonBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `请求体超过 ${Math.round(limit / 1024)} KB 限制`);
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "请求体不是有效的 JSON");
  }
}

export const randomId = (bytes = 12) => crypto.randomBytes(bytes).toString("base64url");

export function createLogBuffer(limit = 200) {
  const items = [];
  return {
    push(entry) {
      items.push(entry);
      if (items.length > limit) items.shift();
    },
    list() {
      return [...items].reverse();
    },
  };
}
