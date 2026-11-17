import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import { join, resolve } from "node:path";

/** Demo gRPC 客户端（只读）：供探针、控制器和负载脚本复用。 */
const rootDir = resolve(process.cwd());
const protoPath = join(rootDir, "vendor/opentelemetry-demo/pb/demo.proto");
const packageDefinition = protoLoader.loadSync(protoPath, {
  keepCase: false,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});

type Cb<T> = (err: grpc.ServiceError | null, res: T) => void;

interface ProductCatalogClient extends grpc.Client {
  listProducts: (req: object, cb: Cb<{ products: Array<{ id: string; name: string }> }>) => void;
  getProduct: (req: { id: string }, cb: Cb<{ id: string; name: string; priceUsd?: { units: string } }>) => void;
}

const proto = grpc.loadPackageDefinition(packageDefinition) as unknown as {
  oteldemo: {
    ProductCatalogService: new (addr: string, creds: grpc.ChannelCredentials) => ProductCatalogClient;
  };
};

export function productCatalog(address = process.env["PRODUCT_CATALOG_ADDR"] ?? "127.0.0.1:3550"): ProductCatalogClient {
  return new proto.oteldemo.ProductCatalogService(address, grpc.credentials.createInsecure());
}

export function call<T>(invoke: (cb: (err: grpc.ServiceError | null, res: unknown) => void) => void): Promise<T> {
  return new Promise((resolveCall, rejectCall) => {
    invoke((err, res) => (err ? rejectCall(err) : resolveCall(res as T)));
  });
}

export async function listProducts(client: ProductCatalogClient): Promise<Array<{ id: string; name: string }>> {
  const res = await call<{ products: Array<{ id: string; name: string }> }>((cb) => client.listProducts({}, cb));
  return res.products ?? [];
}

export async function getProduct(client: ProductCatalogClient, id: string): Promise<{ id: string; name: string }> {
  return call<{ id: string; name: string }>((cb) => client.getProduct({ id }, cb));
}

export function closeQuietly(client: grpc.Client): void {
  client.close();
}
