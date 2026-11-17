import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

const rootDir = resolve(process.cwd());
const composeDir = join(rootDir, "work/lab/compose");
const envFile = join(rootDir, "work/lab/demo.env");

const files = ["compose.piops.yaml", "compose.observability.piops.yaml", "piops.localhost.yaml"].map((f) => join(composeDir, f));
const args = [
  "compose",
  ...files.flatMap((f) => ["-f", f]),
  "--project-name",
  "piops-demo",
  "--project-directory",
  join(rootDir, "vendor/opentelemetry-demo"),
  "--env-file",
  envFile,
];

const keepData = !process.argv.includes("--volumes");
try {
  execFileSync("docker", [...args, "down", ...(keepData ? [] : ["-v"])], { cwd: rootDir, encoding: "utf8", timeout: 300_000 });
  console.log("已停止 piops-demo" + (keepData ? "（保留数据卷）" : "（含数据卷）"));
} catch (error) {
  const e = error as { stderr?: string; message?: string };
  console.error("停止失败：" + String(e.stderr ?? e.message).slice(0, 1000));
  process.exit(1);
}
