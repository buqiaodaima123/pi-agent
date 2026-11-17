import { closeQuietly, getProduct, listProducts, productCatalog } from "./lib/demo-client.js";

/**
 * 请求 profile（规格 §13.1）。当前实现 normal / product_detail；
 * checkout / intl_checkout 需要构造完整下单请求体，尚未实现，运行时会显式拒绝而不是假装完成。
 */
const profile = process.argv[2] ?? "normal";
const seconds = Number(process.argv[3] ?? "30");
const frontend = process.env["FRONTEND_URL"] ?? "http://127.0.0.1:8080";
const productIds = ["OLJCESPC7Z", "2ZYFJ3GM2N", "LS4PSXUNUM", "9SIQT8TOJO"];
const deadline = Date.now() + seconds * 1_000;

async function hit(url: string, init?: RequestInit): Promise<number> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
  await res.arrayBuffer();
  return res.status;
}

if (profile === "checkout" || profile === "intl_checkout") {
  console.error("profile " + profile + " 尚未实现：需要完整下单请求体（cart + shipping + payment）。");
  process.exit(2);
}

const client = productCatalog();
let count = 0;
const statuses: Record<string, number> = {};
try {
  while (Date.now() < deadline) {
    if (profile === "normal") {
      for (const path of ["/", "/api/products", "/api/products/" + productIds[0]]) {
        const code = await hit(frontend + path);
        statuses[path + ":" + code] = (statuses[path + ":" + code] ?? 0) + 1;
      }
      await listProducts(client);
    } else if (profile === "product_detail") {
      const id = productIds[count % productIds.length] as string;
      const code = await hit(frontend + "/api/products/" + id);
      statuses["detail:" + code] = (statuses["detail:" + code] ?? 0) + 1;
      try {
        await getProduct(client, id);
      } catch {
        /* 故障期允许失败，计数即可 */
      }
    } else {
      console.error("未知 profile：" + profile + "（可用：normal / product_detail）");
      process.exit(2);
    }
    count += 1;
    await new Promise((r) => setTimeout(r, 1_000));
  }
} finally {
  closeQuietly(client);
}

console.log(JSON.stringify({ profile, seconds, iterations: count, statuses }, null, 2));
