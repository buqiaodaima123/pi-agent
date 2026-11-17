import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import { join, resolve } from "node:path";

/**
 * 真实 gRPC 探针：直接调用 demo 的 ProductCatalogService。
 * 用途：G1 验证「真实请求 → 服务 → 遥测」链路，而不是只看容器是否 Up。
 */
const rootDir = resolve(process.cwd());
const protoPath = join(rootDir, "vendor/opentelemetry-demo/pb/demo.proto");
const address = process.argv[2] ?? "127.0.0.1:3550";
const productId = process.argv[3] ?? "OLJCESPC7Z";

const packageDefinition = protoLoader.loadSync(protoPath, {
  keepCase: false,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});
const proto = grpc.loadPackageDefinition(packageDefinition) as unknown as {
  oteldemo: {
    ProductCatalogService: new (addr: string, creds: grpc.ChannelCredentials) => grpc.Client & {
      listProducts: (req: object, cb: (err: grpc.ServiceError | null, res: unknown) => void) => void;
      getProduct: (req: { id: string }, cb: (err: grpc.ServiceError | null, res: unknown) => void) => void;
    };
  };
};

const client = new proto.oteldemo.ProductCatalogService(address, grpc.credentials.createInsecure());

function call<T>(fn: (cb: (err: grpc.ServiceError | null, res: T) => void) => void): Promise<T> {
  return new Promise((resolveCall, rejectCall) => {
    const deadline = new Date(Date.now() + 8_000);
    void deadline;
    fn((err, res) => (err ? rejectCall(err) : resolveCall(res)));
  });
}

try {
  const list = await call<{ products: Array<{ id: string; name: string }> }>((cb) => client.listProducts({}, cb));
  console.log("listProducts count=" + list.products.length + " first=" + list.products[0]?.name);
  const product = await call<{ id: string; name: string; priceUsd?: { units: string } }>((cb) => client.getProduct({ id: productId }, cb));
  console.log(JSON.stringify({ ok: true, id: product.id, name: product.name, priceUnits: product.priceUsd?.units ?? null }));
  client.close();
} catch (error) {
  console.error("gRPC 调用失败：" + (error as Error).message);
  client.close();
  process.exitCode = 1;
}
