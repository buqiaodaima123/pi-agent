import https from "node:https";
import { URL } from "node:url";

/**
 * 飞书 HTTP 客户端（只用 node:https + IPv4）。
 * 说明：本机 Node 的 fetch(undici) 连接 open.feishu.cn 会超时，而 https family=4 正常，
 * 因此这里不依赖 fetch/undici，避免评测机环境差异。
 */
export interface FeishuConfig {
  readonly appId: string;
  readonly appSecret: string;
}

interface TokenCache {
  token: string;
  expiresAt: number;
}

let cache: TokenCache | null = null;

function request<T>(options: { method: "GET" | "POST" | "PATCH"; path: string; body?: unknown; token?: string }): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const url = new URL("https://open.feishu.cn" + options.path);
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: options.method,
        family: 4,
        timeout: 15_000,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }),
          ...(options.token === undefined ? {} : { authorization: "Bearer " + options.token }),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw) as T);
          } catch (error) {
            reject(new Error("非 JSON 响应（" + res.statusCode + "）：" + raw.slice(0, 200)));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("feishu request timeout")));
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export async function getTenantToken(config: FeishuConfig): Promise<string> {
  if (cache !== null && cache.expiresAt > Date.now() + 60_000) return cache.token;
  const res = await request<{ code: number; msg: string; tenant_access_token?: string; expire?: number }>({
    method: "POST",
    path: "/open-apis/auth/v3/tenant_access_token/internal",
    body: { app_id: config.appId, app_secret: config.appSecret },
  });
  if (res.code !== 0 || res.tenant_access_token === undefined) {
    throw new Error("FEISHU_AUTH_FAILED: " + res.code + " " + res.msg);
  }
  cache = { token: res.tenant_access_token, expiresAt: Date.now() + (res.expire ?? 7200) * 1000 };
  return cache.token;
}

export interface ChatInfo {
  readonly chatId: string;
  readonly name: string;
  readonly chatMode: string;
}

export async function listChats(config: FeishuConfig): Promise<ChatInfo[]> {
  const token = await getTenantToken(config);
  const res = await request<{ code: number; msg: string; data?: { items?: Array<{ chat_id: string; name: string; chat_mode: string }> } }>({
    method: "GET",
    path: "/open-apis/im/v1/chats?page_size=50",
    token,
  });
  if (res.code !== 0) throw new Error("FEISHU_LIST_CHATS_FAILED: " + res.code + " " + res.msg);
  return (res.data?.items ?? []).map((item) => ({ chatId: item.chat_id, name: item.name, chatMode: item.chat_mode }));
}

export async function getBotInfo(config: FeishuConfig): Promise<{ name: string; openId: string }> {
  const token = await getTenantToken(config);
  const res = await request<{ code: number; msg: string; bot?: { app_name: string; open_id: string } }>({ method: "GET", path: "/open-apis/bot/v3/info", token });
  if (res.code !== 0) throw new Error("FEISHU_BOT_INFO_FAILED: " + res.code + " " + res.msg);
  return { name: res.bot?.app_name ?? "", openId: res.bot?.open_id ?? "" };
}

export async function sendCard(config: FeishuConfig, chatId: string, card: unknown, notificationId?: string): Promise<string> {
  const token = await getTenantToken(config);
  const res = await request<{ code: number; msg: string; data?: { message_id: string } }>({
    method: "POST",
    path: "/open-apis/im/v1/messages?receive_id_type=chat_id",
    token,
    body: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card),
      ...(notificationId === undefined ? {} : { uuid: notificationId }) },
  });
  if (res.code !== 0) throw new Error("FEISHU_SEND_FAILED: " + res.code + " " + res.msg);
  return res.data?.message_id ?? "";
}

export async function sendText(config: FeishuConfig, chatId: string, text: string): Promise<string> {
  const token = await getTenantToken(config);
  const res = await request<{ code: number; msg: string; data?: { message_id: string } }>({
    method: "POST",
    path: "/open-apis/im/v1/messages?receive_id_type=chat_id",
    token,
    body: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
  });
  if (res.code !== 0) throw new Error("FEISHU_SEND_FAILED: " + res.code + " " + res.msg);
  return res.data?.message_id ?? "";
}
