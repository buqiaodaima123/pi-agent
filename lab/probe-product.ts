import { closeQuietly, getProduct, listProducts, productCatalog } from "./lib/demo-client.js";

const client = productCatalog(process.argv[2] ?? "127.0.0.1:3550");
const productId = process.argv[3] ?? "OLJCESPC7Z";

try {
  const products = await listProducts(client);
  console.log("listProducts count=" + products.length + " first=" + products[0]?.name);
  const product = await getProduct(client, productId);
  console.log(JSON.stringify({ ok: true, id: product.id, name: product.name }));
} catch (error) {
  console.error("gRPC 调用失败：" + (error as Error).message);
  process.exitCode = 1;
} finally {
  closeQuietly(client);
}
