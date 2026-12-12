import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import fs from "node:fs";
import type { AppConfig } from "../config.js";
import { AuthManager, runAuthorizationFlow } from "../oauth/flow.js";
import { CloudreveClient, CloudreveApiError } from "../cloudreve/client.js";
import { CacheStore, resolveUnderRoot } from "../cache/store.js";
import { toFileUri } from "../cloudreve/uri.js";
import { formatCatalog, searchOperations, type OpCtx } from "../api/operations.js";
import { allowAdminFromEnv, executeCode, executeDisabledFromEnv } from "./execute.js";

/**
 * Slim core toolset — deliberately small schemas, because every registered
 * tool's definition is paid in context tokens on every model turn.
 * The full API surface (shares lifecycle, workflow/tasks, DAV, metadata,
 * permissions, cache helpers, admin, raw REST) lives behind
 * `cloudreve_search` + `cloudreve_execute` (cr.*) instead of ~70 tool
 * schemas. See README "Token efficiency".
 */
function ok(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function fail(err: unknown) {
  const message =
    err instanceof CloudreveApiError
      ? err.message
      : err instanceof Error
        ? err.message
        : String(err);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true as const,
  };
}

async function attempt(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export function createServer(cfg: AppConfig): McpServer {
  const auth = new AuthManager(cfg);
  const client = new CloudreveClient(cfg, auth);
  const cache = new CacheStore(cfg.cacheRoot);
  fs.mkdirSync(cfg.downloadRoot, { recursive: true });
  const ctx: OpCtx = { client, cache, cfg };
  const allowAdmin = allowAdminFromEnv();
  const executeEnabled = !executeDisabledFromEnv();

  const server = new McpServer({
    name: "cloudreve-mcp",
    version: "1.1.0",
  });

  server.tool("authorize", "OAuth authorize (PKCE); stores tokens locally", {
    open_browser: z.boolean().optional(),
    timeout_ms: z.number().int().positive().optional(),
  }, async (args) => {
    try {
      const { tokens } = await runAuthorizationFlow(cfg, {
        open: args.open_browser ?? true,
        timeoutMs: args.timeout_ms ?? 300_000,
      });
      return ok({ status: "authorized", access_expires_at: tokens.access_expires_at, has_refresh_token: Boolean(tokens.refresh_token) });
    } catch (e) { return fail(e); }
  });

  server.tool("auth_status", "Local token status", {}, async () => ok(auth.status()));

  server.tool("logout", "Revoke session server-side, then clear local tokens", {}, async () => {
    let serverRevoked = false;
    try { await client.signOut(); serverRevoked = true; } catch { /* token may already be invalid */ }
    auth.logout();
    return ok({ status: "logged_out", server_revoked: serverRevoked });
  });

  server.tool("get_account", "Profile + storage quota + auth status", {}, async () =>
    ok({
      auth: auth.status(),
      profile: await attempt(() => client.userInfo()),
      capacity: await attempt(() => client.storageCapacity()),
    }),
  );

  server.tool("list_files", "List folder", {
    path: z.string().optional(),
    page: z.number().int().min(0).optional(),
    page_size: z.number().int().min(1).max(500).optional(),
    order_by: z.string().optional(),
  }, async (args) => {
    try { return ok(await client.list(args.path || "/", args.page ?? 0, args.page_size ?? 50, { orderBy: args.order_by })); }
    catch (e) { return fail(e); }
  });

  server.tool("search_files", "Search by name/size/date/type/category", {
    query: z.string().optional(),
    path: z.string().optional(),
    type: z.enum(["file", "folder"]).optional(),
    category: z.enum(["image", "video", "audio", "document"]).optional(),
    min_size: z.number().int().min(0).optional(),
    max_size: z.number().int().min(0).optional(),
    page: z.number().int().min(0).optional(),
    page_size: z.number().int().min(1).max(500).optional(),
  }, async (args) => {
    try {
      return ok(await client.searchFiles({
        path: args.path, name: args.query, type: args.type, category: args.category,
        sizeGte: args.min_size, sizeLte: args.max_size,
        page: args.page ?? 0, pageSize: args.page_size ?? 50,
      }));
    } catch (e) { return fail(e); }
  });

  server.tool("get_file_properties", "Info by path or file_id", {
    path: z.string().optional(),
    file_id: z.string().optional(),
    extended: z.boolean().optional(),
  }, async (args) => {
    try {
      if (!args.path && !args.file_id) throw new Error("Provide path or file_id");
      return ok(await client.getInfo({ uri: args.path ? toFileUri(args.path) : undefined, id: args.file_id, extended: args.extended ?? true }));
    } catch (e) { return fail(e); }
  });

  server.tool("create_directory", "Create folder", {
    path: z.string(),
  }, async (args) => {
    try { return ok(await client.createDirectory(args.path)); } catch (e) { return fail(e); }
  });

  server.tool("write_file", "Write text file (create/replace)", {
    path: z.string(),
    text: z.string(),
  }, async (args) => {
    try { await client.uploadContent(args.path, args.text); return ok({ status: "written", path: args.path }); }
    catch (e) { return fail(e); }
  });

  server.tool("upload_file", "Upload local file; remote_path includes filename", {
    remote_path: z.string(),
    local_path: z.string(),
  }, async (args) => {
    try { await client.upload(args.remote_path, args.local_path); return ok({ status: "uploaded", remote_path: args.remote_path }); }
    catch (e) { return fail(e); }
  });

  server.tool("download_file", "Download into download root", {
    path: z.string(),
    local_path: z.string().optional(),
  }, async (args) => {
    try {
      const name = await client.resolveRemoteFileName(args.path);
      const dest = resolveUnderRoot(cfg.downloadRoot, args.local_path || "", name);
      await client.downloadToFile(args.path, dest);
      return ok({ saved_to: dest, download_root: cfg.downloadRoot });
    } catch (e) { return fail(e); }
  });

  server.tool("get_download_url", "Temporary download URL", {
    path: z.string(),
  }, async (args) => {
    try { return ok({ url: await client.getDownloadUrl(args.path) }); } catch (e) { return fail(e); }
  });

  server.tool("rename_file", "Rename file/folder", {
    path: z.string(),
    new_name: z.string(),
  }, async (args) => {
    try { return ok(await client.rename(args.path, args.new_name)); } catch (e) { return fail(e); }
  });

  server.tool("move_file", "Move into folder", {
    path: z.string(),
    destination_path: z.string(),
  }, async (args) => {
    try { await client.move(args.path, args.destination_path); return ok({ status: "moved" }); }
    catch (e) { return fail(e); }
  });

  server.tool("copy_file", "Copy into folder", {
    path: z.string(),
    destination_path: z.string(),
  }, async (args) => {
    try { await client.copy(args.path, args.destination_path); return ok({ status: "copied" }); }
    catch (e) { return fail(e); }
  });

  server.tool("delete_file", "Delete (soft to trash by default)", {
    path: z.string(),
    skip_soft_delete: z.boolean().optional(),
    unlink: z.boolean().optional(),
  }, async (args) => {
    try {
      await client.delete(args.path, { skipSoftDelete: args.skip_soft_delete ?? false, unlink: args.unlink ?? false });
      return ok({ status: "deleted" });
    } catch (e) { return fail(e); }
  });

  server.tool("list_trash", "List trash bin", {
    page: z.number().int().min(0).optional(),
    page_size: z.number().int().min(1).max(500).optional(),
  }, async (args) => {
    try { return ok(await client.listTrash(args.page ?? 0, args.page_size ?? 50)); }
    catch (e) { return fail(e); }
  });

  server.tool("restore_file", "Restore trash items by name/id/path/URI", {
    items: z.array(z.string()).min(1),
  }, async (args) => {
    try { return ok(await client.restoreFromTrash(args.items)); } catch (e) { return fail(e); }
  });

  server.tool("get_share_url", "Create share link", {
    path: z.string(),
    password: z.string().optional(),
    expire: z.number().int().min(0).optional(),
    downloads: z.number().int().min(0).optional(),
  }, async (args) => {
    try {
      return ok(await client.getShareUrl(args.path, {
        password: args.password, expire: args.expire, downloads: args.downloads,
        is_private: Boolean(args.password), share_view: true,
      }));
    } catch (e) { return fail(e); }
  });

  server.tool("get_source_url", "Create direct link, return URL", {
    path: z.string(),
  }, async (args) => {
    try { return ok({ url: await client.getSourceUrl(args.path) }); } catch (e) { return fail(e); }
  });

  if (executeEnabled) {
    server.tool("cloudreve_search", "Search full API catalog (cr.* ops for cloudreve_execute)", {
      query: z.string(),
    }, async (args) => {
      try {
        const ops = searchOperations(args.query, allowAdmin);
        if (ops.length === 0) return ok(`No operations match "${args.query}". Try broader keywords, or cr.help() in execute.`);
        return ok(formatCatalog(ops));
      } catch (e) { return fail(e); }
    });

    server.tool(
      "cloudreve_execute",
      "Run JS async code with cr.* ops + api(method,path,{query,body}); cr.help() lists ops, only logs/result return",
      {
        code: z.string(),
        timeout_ms: z.number().int().positive().optional(),
      },
      async (args) => {
        try {
          const { output, result } = await executeCode(args.code, ctx, {
            allowAdmin,
            timeoutMs: args.timeout_ms ?? 120_000,
          });
          const parts: string[] = [];
          if (output) parts.push(`--- output ---\n${output}`);
          if (result) parts.push(`--- result ---\n${result}`);
          return ok(parts.length ? parts.join("\n") : "(no output)");
        } catch (e) { return fail(e); }
      },
    );
  }

  return server;
}
