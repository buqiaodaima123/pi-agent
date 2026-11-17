import { randomUUID } from "node:crypto";
import { closeQuietly, getProduct, listProducts, productCatalog } from "./lib/demo-client.js";

/**
 * 请求 profile（规格 §13.1）：normal / product_detail / checkout / intl_checkout。
 * checkout 走前端真实 API：POST /api/cart 加购 → POST /api/checkout 下单。
 */
const profile = process.argv[2] ?? "normal";
const seconds = Number(process.argv[3] ?? "30");
const frontend = process.env["FRONTEND_URL"] ?? "http://127.0.0.1:8080";
const productIds = ["OLJCESPC7Z", "2ZYFJ3GM2N", "LS4PSXUNUM", "9SIQT8TOJO"];
const deadline = Date.now() + seconds * 1_000;

async function hit(path: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  try {
    const res = await fetch(frontend + path, { ...init, signal: AbortSignal.timeout(30_000) });
    return { status: res.status, body: await res.text() };
  } catch (error) {
    // 故障期请求超时是预期现象，计入统计而不是中断整个 profile
    return { status: 0, body: (error as Error).message.slice(0, 120) };
  }
}

function orderBody(userId: string, currency: string, country: string, city: string) {
  return {
    userId,
    userCurrency: currency,
    email: "probe@example.com",
    address: { streetAddress: "1 Demo Street", city, state: "CA", country, zipCode: "94016" },
    creditCard: { creditCardNumber: "4432801561520454", creditCardCvv: 672, creditCardExpirationYear: 2030, creditCardExpirationMonth: 1 },
  };
}

async function runCheckout(country: string, currency: string, city: string): Promise<number> {
  const userId = randomUUID();
  const productId = productIds[Math.floor(Math.random() * productIds.length)] as string;
  const add = await hit("/api/cart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId, item: { productId, quantity: 1 } }),
  });
  if (add.status !== 200) return add.status;
  const order = await hit("/api/checkout?currencyCode=" + currency, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(orderBody(userId, currency, country, city)),
  });
  return order.status;
}

if (!["normal", "product_detail", "checkout", "intl_checkout"].includes(profile)) {
  console.error("未知 profile：" + profile + "（可用：normal / product_detail / checkout / intl_checkout）");
  process.exit(2);
}

const client = profile === "normal" || profile === "product_detail" ? productCatalog() : null;
let count = 0;
const statuses: Record<string, number> = {};

try {
  while (Date.now() < deadline) {
    if (profile === "normal") {
      for (const path of ["/", "/api/products", "/api/products/" + productIds[0]]) {
        const r = await hit(path);
        statuses[path + ":" + r.status] = (statuses[path + ":" + r.status] ?? 0) + 1;
      }
      if (client !== null) await listProducts(client);
    } else if (profile === "product_detail") {
      const id = productIds[count % productIds.length] as string;
      const r = await hit("/api/products/" + id);
      statuses["detail:" + r.status] = (statuses["detail:" + r.status] ?? 0) + 1;
      if (client !== null) {
        try {
          await getProduct(client, id);
        } catch {
          /* 故障期允许失败 */
        }
      }
    } else if (profile === "checkout") {
      const code = await runCheckout("United States", "USD", "San Francisco");
      statuses["checkout:" + code] = (statuses["checkout:" + code] ?? 0) + 1;
    } else {
      const code = await runCheckout("Japan", "JPY", "Tokyo");
      statuses["intl:" + code] = (statuses["intl:" + code] ?? 0) + 1;
    }
    count += 1;
    await new Promise((r) => setTimeout(r, 1_000));
  }
} finally {
  if (client !== null) closeQuietly(client);
}

console.log(JSON.stringify({ profile, seconds, iterations: count, statuses }, null, 2));
