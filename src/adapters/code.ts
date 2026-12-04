import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** 代码只读适配：只允许注册仓库、允许路径、已登记 revision；git 用参数数组，不经过 shell。 */
export interface CodeRepository {
  readonly id: string;
  readonly root: string;
  readonly allowedPaths: readonly string[];
}

const SHA_RE = /^[0-9a-f]{40}$/;

function assertRevision(revision: string): void {
  if (!SHA_RE.test(revision)) throw new Error("INVALID_ARGUMENT: revision 必须是完整 40 位 SHA");
}

function normalizePath(path: string): string {
  const cleaned = path.replace(/\\/g, "/");
  if (cleaned.startsWith("/") || cleaned.includes("..") || cleaned.includes("\u0000")) {
    throw new Error("OUT_OF_SCOPE: 非法路径");
  }
  return cleaned;
}

function assertAllowed(repo: CodeRepository, path: string): void {
  if (!repo.allowedPaths.some((prefix) => path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/"))) {
    throw new Error("OUT_OF_SCOPE: 路径不在允许范围：" + path);
  }
}

export function readCode(repo: CodeRepository, revision: string, path: string, startLine = 1, endLine = 160): { text: string; totalLines: number; sha: string; path: string } {
  assertRevision(revision);
  const safe = normalizePath(path);
  assertAllowed(repo, safe);
  const content = execFileSync("git", ["-C", repo.root, "show", revision + ":" + safe], { encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
  const lines = content.split(/\r?\n/);
  const start = Math.max(1, Math.min(startLine, Math.max(lines.length, 1)));
  const end = Math.max(start, Math.min(endLine, start + 159, lines.length));
  return { text: lines.slice(start - 1, end).map((line, index) => start + index + "\t" + line).join("\n"), totalLines: lines.length, sha: revision, path: safe };
}

export function searchCode(repo: CodeRepository, revision: string, query: string, pathPrefix?: string, limit = 30): Array<{ path: string; line: number; text: string }> {
  assertRevision(revision);
  if (query.length === 0 || query.length > 200) throw new Error("INVALID_ARGUMENT: query 长度 1-200");
  const paths = pathPrefix === undefined ? repo.allowedPaths : repo.allowedPaths.filter((p) => p.startsWith(pathPrefix));
  if (paths.length === 0) throw new Error("OUT_OF_SCOPE: 无匹配的允许路径");
  const results: Array<{ path: string; line: number; text: string }> = [];
  for (const prefix of paths) {
    let out = "";
    try {
      out = execFileSync("git", ["-C", repo.root, "--literal-pathspecs", "grep", "-n", "-F", "-e", query, revision, "--", prefix], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (error) {
      const e = error as { status?: number; stdout?: string };
      if (e.status === 1) continue; // 无匹配
      throw error;
    }
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const m = /^([0-9a-f]{40}):([^:]+):(\d+):(.*)$/.exec(line);
      if (m === null) continue;
      results.push({ path: m[2] as string, line: Number(m[3]), text: (m[4] as string).slice(0, 300) });
      if (results.length >= limit) return results;
    }
  }
  return results;
}

export function diffCode(repo: CodeRepository, fromRevision: string, toRevision: string, path?: string, maxLines = 200): { text: string; truncated: boolean } {
  assertRevision(fromRevision);
  assertRevision(toRevision);
  const args = ["-C", repo.root, "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=3", fromRevision, toRevision];
  if (repo.allowedPaths.length === 0) throw new Error("OUT_OF_SCOPE: 服务没有允许读取的源码路径");
  if (path !== undefined) {
    const safe = normalizePath(path);
    assertAllowed(repo, safe);
    args.push("--", safe);
  } else {
    args.push("--", ...repo.allowedPaths);
  }
  const out = execFileSync("git", args, { encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
  const lines = out.split(/\r?\n/);
  return { text: lines.slice(0, maxLines).join("\n"), truncated: lines.length > maxLines };
}

export function defaultRepository(rootDir: string): CodeRepository {
  return { id: "otel-demo", root: join(rootDir, "vendor/opentelemetry-demo"), allowedPaths: ["src/"] };
}
