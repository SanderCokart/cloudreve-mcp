/**
 * Code-mode execution: run model-written JavaScript against the operation
 * registry (`cr.*`) entirely server-side, returning only logs + final result.
 * This keeps intermediate results and the full API catalog out of the model
 * context (see Anthropic "Code execution with MCP" / Cloudflare Code Mode).
 *
 * Trust model: this server already runs locally with the user's OAuth token
 * and the calling agent (e.g. Cursor) typically has shell access to the same
 * machine, so execute is treated as trusted local code. The sandbox still
 * withholds process/require/fetch/filesystem access, freezes the API object,
 * bans eval/Function generation, gates /admin/* behind CLOUDREVE_ALLOW_ADMIN=1,
 * and can be removed entirely with CLOUDREVE_DISABLE_EXECUTE=1.
 */
import vm from "node:vm";
import {
  OPERATIONS,
  formatCatalog,
  searchOperations,
  type OpCtx,
  type Operation,
} from "../api/operations.js";

export function allowAdminFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CLOUDREVE_ALLOW_ADMIN || "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function executeDisabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CLOUDREVE_DISABLE_EXECUTE || "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

const MAX_OUTPUT_CHARS = 12_000;

function truncate(s: string): string {
  return s.length > MAX_OUTPUT_CHARS
    ? `${s.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated ${s.length - MAX_OUTPUT_CHARS} chars]`
    : s;
}

function stringifyResult(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return truncate(JSON.stringify(value, null, 2) ?? String(value));
  } catch {
    return truncate(String(value));
  }
}

export interface ExecuteOutcome {
  output: string;
  result: string;
}

export async function executeCode(
  code: string,
  ctx: OpCtx,
  opts: { allowAdmin: boolean; timeoutMs?: number } = { allowAdmin: false },
): Promise<ExecuteOutcome> {
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 120_000, 1_000), 300_000);
  let cancelled = false;
  const guard = () => {
    if (cancelled) throw new Error("execution cancelled (timeout)");
  };

  const ops = opts.allowAdmin ? OPERATIONS : OPERATIONS.filter((o) => !o.admin);
  const cr: Record<string, unknown> = {};
  for (const op of ops) {
    cr[op.name] = async (args: Record<string, unknown> = {}) => {
      guard();
      return op.run(ctx, args ?? {});
    };
  }
  cr.help = (query?: string) =>
    formatCatalog(searchOperations(query ?? "", opts.allowAdmin, query ? 25 : 500));
  cr.ops = ops.map((o: Operation) => o.name);
  Object.freeze(cr);

  const api = async (
    method: string,
    apiPath: string,
    callOpts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  ) => {
    guard();
    if (!apiPath || apiPath.startsWith("//") || /^https?:\/\//i.test(apiPath)) {
      throw new Error(`api path must be relative, starting with "/": ${apiPath}`);
    }
    const clean = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    if (!opts.allowAdmin && (clean === "/admin" || clean.startsWith("/admin/"))) {
      throw new Error(
        "Admin APIs are disabled. Set CLOUDREVE_ALLOW_ADMIN=1 on the server to enable /admin/* calls.",
      );
    }
    return ctx.client.api(method.toUpperCase(), clean, callOpts);
  };
  Object.freeze(api);

  const logs: string[] = [];
  const capture = (...args: unknown[]) =>
    logs.push(args.map((a) => (typeof a === "string" ? a : stringifyResult(a) || String(a))).join(" "));
  const fakeConsole = { log: capture, info: capture, warn: capture, error: capture };

  const sandbox: Record<string, unknown> = {
    cr,
    api,
    console: fakeConsole,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
  };
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: "cloudreve-execute.js" });
  const runPromise = script.runInContext(context, { timeout: timeoutMs }) as Promise<unknown>;

  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cancelled = true;
      reject(new Error(`execution timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const value = await Promise.race([runPromise, timeoutPromise]);
    return { output: truncate(logs.join("\n")), result: stringifyResult(value) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const prior = logs.join("\n");
    throw new Error(prior ? `${message}\n--- output before error ---\n${truncate(prior)}` : message);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
