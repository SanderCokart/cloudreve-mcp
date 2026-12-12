import { describe, expect, it } from "vitest";
import {
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
} from "../src/oauth/pkce.js";
import { TokenStore } from "../src/oauth/storage.js";
import {
  buildAuthorizeUrl,
  tokensFromOAuthResponse,
  refreshAccessToken,
} from "../src/oauth/flow.js";
import { loadConfig } from "../src/config.js";
import { toFileUri, parentPath, baseName, uriToPath } from "../src/cloudreve/uri.js";
import { CacheStore, resolveUnderRoot, looksLikeDirectory } from "../src/cache/store.js";
import { CloudreveClient, CloudreveApiError } from "../src/cloudreve/client.js";
import { encodeBoolset, defaultSharePermissions, PERM_READ_ONLY } from "../src/cloudreve/permissions.js";
import { OPERATIONS, searchOperations } from "../src/api/operations.js";
import { executeCode } from "../src/tools/execute.js";
import type { AuthManager } from "../src/oauth/flow.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("PKCE", () => {
  it("generates verifier in allowed charset and length", () => {
    const v = generateCodeVerifier(64);
    expect(v).toHaveLength(64);
    expect(v).toMatch(/^[A-Za-z0-9\-._~]+$/);
  });

  it("produces stable S256 challenge", () => {
    const v = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    // Known RFC 7636 example challenge for this verifier
    expect(generateCodeChallenge(v)).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("generates unique states", () => {
    expect(generateState()).not.toEqual(generateState());
  });
});

describe("URI helpers", () => {
  it("converts paths to File URIs", () => {
    expect(toFileUri("/")).toBe("cloudreve://my");
    expect(toFileUri("/docs")).toBe("cloudreve://my/docs");
    expect(toFileUri("docs/a.md")).toBe("cloudreve://my/docs/a.md");
    expect(toFileUri("cloudreve://my/x")).toBe("cloudreve://my/x");
  });

  it("encodes spaces in segments", () => {
    expect(toFileUri("/Luke's AMA")).toContain("Luke");
    expect(toFileUri("/a b/c")).toBe("cloudreve://my/a%20b/c");
  });

  it("parent/base helpers", () => {
    expect(parentPath("/a/b/c.md")).toBe("/a/b");
    expect(parentPath("/a")).toBe("/");
    expect(baseName("/a/b/c.md")).toBe("c.md");
    expect(uriToPath("cloudreve://my/docs")).toBe("/docs");
  });
});

describe("TokenStore", () => {
  it("saves and loads tokens", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crmcp-"));
    const store = new TokenStore(path.join(dir, "tokens.json"));
    const tokens = tokensFromOAuthResponse({
      access_token: "a",
      refresh_token: "r",
      token_type: "Bearer",
      expires_in: 3600,
    });
    store.save(tokens);
    const loaded = store.load();
    expect(loaded?.access_token).toBe("a");
    expect(store.isAccessTokenValid(loaded!)).toBe(true);
    store.clear();
    expect(store.load()).toBeNull();
  });
});

describe("loadConfig", () => {
  it("requires CLOUDREVE_BASE_URL", () => {
    expect(() => loadConfig({})).toThrow(/CLOUDREVE_BASE_URL/);
  });

  it("derives OAuth endpoints from base URL", () => {
    const cfg = loadConfig({
      CLOUDREVE_BASE_URL: "https://cloud.example.com",
      CLOUDREVE_CLIENT_ID: "c",
      CLOUDREVE_CLIENT_SECRET: "s",
    });
    expect(cfg.apiBase).toBe("https://cloud.example.com/api/v4");
    expect(cfg.authEndpoint).toBe("https://cloud.example.com/session/authorize");
    expect(cfg.scopes).toContain("offline_access");
    expect(cfg.scopes).toContain("Files.Read");
  });
});

describe("OAuth URL + refresh", () => {
  it("builds authorize URL with PKCE params", () => {
    const cfg = loadConfig({
      CLOUDREVE_BASE_URL: "https://cloud.example.com",
      CLOUDREVE_CLIENT_ID: "client-1",
      CLOUDREVE_CLIENT_SECRET: "secret",
    });
    const url = buildAuthorizeUrl(cfg, {
      state: "st",
      codeChallenge: "ch",
    });
    expect(url).toContain("https://cloud.example.com/session/authorize?");
    expect(url).toContain("client_id=client-1");
    expect(url).toContain("code_challenge=ch");
    expect(url).toContain("code_challenge_method=S256");
    expect(url).toContain("response_type=code");
  });

  it("refreshes tokens via mocked fetch", async () => {
    const cfg = loadConfig({
      CLOUDREVE_BASE_URL: "https://cloud.example.com",
      CLOUDREVE_CLIENT_ID: "client-1",
      CLOUDREVE_CLIENT_SECRET: "secret",
    });
    const original = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            access_token: "new-access",
            refresh_token: "new-refresh",
            access_expires: new Date(Date.now() + 3600_000).toISOString(),
            refresh_expires: new Date(Date.now() + 86400_000).toISOString(),
          },
          msg: "",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    try {
      const tokens = await refreshAccessToken(cfg, "old-refresh");
      expect(tokens.access_token).toBe("new-access");
      expect(tokens.refresh_token).toBe("new-refresh");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("download path safety", () => {
  it("rejects traversal", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "crmcp-dl-"));
    expect(() => resolveUnderRoot(root, "../../etc/passwd", "x")).toThrow(
      /escapes/,
    );
  });

  it("treats extensionless local_path as directory", () => {
    expect(looksLikeDirectory("tmp")).toBe(true);
    expect(looksLikeDirectory("tmp/")).toBe(true);
    expect(looksLikeDirectory("tmp/a.md")).toBe(false);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "crmcp-dl-"));
    const dest = resolveUnderRoot(root, "tmp", "report.pdf");
    expect(dest.replace(/\\/g, "/")).toMatch(/tmp\/report\.pdf$/);
  });
});

describe("CacheStore", () => {
  it("writes, lists, and verifies presign", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "crmcp-cache-"));
    const cache = new CacheStore(root, "test-secret");
    cache.writeText("tmp/note.txt", "hello");
    const entries = cache.list("tmp");
    expect(entries.some((e) => e.path === "tmp/note.txt")).toBe(true);
    const signed = cache.presign("tmp/note.txt", 60);
    expect(cache.verifyPresign(signed.path, signed.expires_at, signed.token)).toBe(
      true,
    );
    expect(cache.verifyPresign(signed.path, signed.expires_at, "bad")).toBe(false);
    expect(() => cache.resolve("../outside")).toThrow(/escapes/);
  });
});

describe("CloudreveClient envelope handling", () => {
  it("surfaces API code errors", async () => {
    const cfg = loadConfig({
      CLOUDREVE_BASE_URL: "https://cloud.example.com",
      CLOUDREVE_CLIENT_ID: "c",
      CLOUDREVE_CLIENT_SECRET: "s",
    });
    const auth = {
      getAccessToken: async () => "token",
    } as AuthManager;
    const client = new CloudreveClient(cfg, auth);
    const original = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 40044, msg: "File Not Found" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    try {
      await expect(client.list("/missing")).rejects.toBeInstanceOf(CloudreveApiError);
      await expect(client.list("/missing")).rejects.toThrow(/40044/);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("lists files on success", async () => {
    const cfg = loadConfig({
      CLOUDREVE_BASE_URL: "https://cloud.example.com",
      CLOUDREVE_CLIENT_ID: "c",
      CLOUDREVE_CLIENT_SECRET: "s",
    });
    const auth = {
      getAccessToken: async () => "token",
    } as AuthManager;
    const client = new CloudreveClient(cfg, auth);
    const original = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = String(input);
      expect(url).toContain("/api/v4/file");
      expect(url).toContain("uri=");
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            files: [
              {
                id: "abc",
                name: "a.md",
                type: 0,
                path: "cloudreve://my/a.md",
                size: 12,
              },
            ],
            pagination: { page: 0, page_size: 50 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    try {
      const data = await client.list("/");
      expect(data.files[0]?.id).toBe("abc");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("boolset / share permissions", () => {
  it("encodes flags LSB-first as base64", () => {
    expect(encodeBoolset([0])).toBe("AQ==");
    expect(encodeBoolset([0, 5])).toBe("IQ==");
    expect(encodeBoolset([])).toBe("AA==");
    expect(PERM_READ_ONLY).toBe("AQ==");
  });

  it("defaults share permissions to read-only for all audiences", () => {
    const p = defaultSharePermissions();
    expect(p.anonymous).toBe("AQ==");
    expect(p.everyone).toBe("AQ==");
    expect(p.same_group).toBe("AQ==");
    expect(p.other).toBe("AQ==");
  });

  it("creates shares via PUT /share with permissions", async () => {
    const cfg = loadConfig({ CLOUDREVE_BASE_URL: "https://cloud.example.com", CLOUDREVE_CLIENT_ID: "c", CLOUDREVE_CLIENT_SECRET: "s" });
    const auth = { getAccessToken: async () => "token" } as AuthManager;
    const client = new CloudreveClient(cfg, auth);
    const original = globalThis.fetch;
    let seenMethod = "";
    let seenBody: any = null;
    globalThis.fetch = async (_input, init) => {
      seenMethod = String((init as RequestInit)?.method || "");
      seenBody = JSON.parse(String((init as RequestInit)?.body || "{}"));
      return new Response(JSON.stringify({ code: 0, data: "https://cloud.example.com/s/abc" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const url = await client.getShareUrl("/x.txt");
      expect(url).toBe("https://cloud.example.com/s/abc");
      expect(seenMethod).toBe("PUT");
      expect(seenBody.uri).toBe("cloudreve://my/x.txt");
      expect(seenBody.permissions.anonymous).toBe("AQ==");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("searchFiles URI conditions", () => {
  it("builds list URI with search query params", async () => {
    const cfg = loadConfig({ CLOUDREVE_BASE_URL: "https://cloud.example.com", CLOUDREVE_CLIENT_ID: "c", CLOUDREVE_CLIENT_SECRET: "s" });
    const auth = { getAccessToken: async () => "token" } as AuthManager;
    const client = new CloudreveClient(cfg, auth);
    const original = globalThis.fetch;
    let seenDecoded = "";
    globalThis.fetch = async (input) => {
      seenDecoded = decodeURIComponent(String(input));
      return new Response(JSON.stringify({ code: 0, data: { files: [] } }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    };
    try {
      await client.searchFiles({ path: "/docs", name: "report", sizeGte: 10, type: "file" });
      expect(seenDecoded).toContain("cloudreve://my/docs?name=report");
      expect(seenDecoded).toContain("size_gte=10");
      expect(seenDecoded).toContain("type=file");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("operation registry + code mode", () => {
  function fakeCtx() {
    const cfg = loadConfig({ CLOUDREVE_BASE_URL: "https://cloud.example.com", CLOUDREVE_CLIENT_ID: "c", CLOUDREVE_CLIENT_SECRET: "s" });
    const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "crmcp-exec-"));
    const client = {
      list: async () => ({ files: [{ name: "a.txt" }, { name: "b.md" }] }),
      api: async () => ({ ok: true }),
    } as unknown as CloudreveClient;
    return { client, cache: new CacheStore(cacheRoot, "s"), cfg };
  }

  it("catalog covers the full user API and hides admin by default", () => {
    expect(OPERATIONS.length).toBeGreaterThan(60);
    expect(searchOperations("remote download torrent", false).map((o) => o.name)).toContain("createRemoteDownload");
    expect(searchOperations("admin users", false).every((o) => !o.admin)).toBe(true);
    expect(searchOperations("admin users", true).map((o) => o.name)).toContain("adminListUsers");
  });

  it("execute runs cr.* code and returns only logs + result", async () => {
    const ctx = fakeCtx();
    const { output, result } = await executeCode(
      `const r = await cr.listFiles({ path: "/" }); const md = r.files.filter(f => f.name.endsWith(".md")); console.log("total", r.files.length); return md.map(f => f.name);`,
      ctx,
      { allowAdmin: false },
    );
    expect(output).toContain("total 2");
    expect(JSON.parse(result)).toEqual(["b.md"]);
  });

  it("sandbox withholds process/require and gates admin paths", async () => {
    const ctx = fakeCtx();
    const { result } = await executeCode(`return [typeof process, typeof require, typeof fetch];`, ctx, { allowAdmin: false });
    expect(JSON.parse(result)).toEqual(["undefined", "undefined", "undefined"]);
    await expect(executeCode(`return await api("GET", "/admin/user");`, ctx, { allowAdmin: false }))
      .rejects.toThrow(/Admin APIs are disabled/);
    await expect(executeCode(`return await api("GET", "https://evil.example/x");`, ctx, { allowAdmin: false }))
      .rejects.toThrow(/must be relative/);
  });

  it("execute times out instead of hanging", async () => {
    const ctx = fakeCtx();
    await expect(executeCode(`await new Promise((r) => setTimeout(r, 5000)); return "late";`, ctx, { allowAdmin: false, timeoutMs: 1000 }))
      .rejects.toThrow(/timed out/);
  });
});

describe("live-found client fixes", () => {
  function mkClient(fetchImpl: typeof fetch) {
    const cfg = loadConfig({ CLOUDREVE_BASE_URL: "https://cloud.example.com", CLOUDREVE_CLIENT_ID: "c", CLOUDREVE_CLIENT_SECRET: "s" });
    const auth = { getAccessToken: async () => "token" } as AuthManager;
    return new CloudreveClient(cfg, auth);
  }

  it("userInfo returns flat OIDC claims (no envelope)", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ sub: "u1", name: "Tester" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    try {
      const client = mkClient(globalThis.fetch);
      const info = (await client.userInfo()) as { sub?: string };
      expect(info.sub).toBe("u1");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("listDavAccounts always sends page_size", async () => {
    const original = globalThis.fetch;
    let seen = "";
    globalThis.fetch = (async (input) => {
      seen = String(input);
      return new Response(JSON.stringify({ code: 0, data: { accounts: [] } }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const client = mkClient(globalThis.fetch);
      await client.listDavAccounts();
      expect(seen).toContain("page_size=20");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("restoreFromTrash uses the trash path UUID, not the short id", async () => {
    const original = globalThis.fetch;
    let restoreBody: any = null;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const method = String((init as RequestInit)?.method || "GET");
      if (method === "POST" && url.includes("/file/restore")) {
        restoreBody = JSON.parse(String((init as RequestInit)?.body || "{}"));
        return new Response(JSON.stringify({ code: 0, data: null }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        code: 0,
        data: {
          files: [{
            id: "EqwF1", name: "trashme.txt", type: 0, size: 9,
            path: "cloudreve://trash/299e13e3-530c-4f03-bc82-451f65fdab82",
          }],
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = mkClient(globalThis.fetch);
      const res = await client.restoreFromTrash(["trashme.txt"]);
      expect(res.restored).toEqual(["trashme.txt"]);
      expect(restoreBody.uris).toEqual(["cloudreve://trash/299e13e3-530c-4f03-bc82-451f65fdab82"]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("updateViewSetting merges strict ExplorerView defaults", async () => {
    const original = globalThis.fetch;
    let seenBody: any = null;
    globalThis.fetch = (async (_input, init) => {
      seenBody = JSON.parse(String((init as RequestInit)?.body || "{}"));
      return new Response(JSON.stringify({ code: 0, data: null }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = mkClient(globalThis.fetch);
      await client.updateViewSetting("/docs", { view: "grid" });
      expect(seenBody.view.page_size).toBe(50);
      expect(seenBody.view.gallery_width).toBe(200);
      expect(seenBody.view.view).toBe("grid");
      expect(seenBody.view.columns).toEqual([{ type: 0 }, { type: 2 }]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("createViewerSession defaults preferred_action to view", async () => {
    const original = globalThis.fetch;
    const bodies: any[] = [];
    globalThis.fetch = (async (_input, init) => {
      bodies.push(JSON.parse(String((init as RequestInit)?.body || "{}")));
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = mkClient(globalThis.fetch);
      await client.createViewerSession("/x.docx", { viewerId: "viewer-1" });
      const put = bodies[bodies.length - 1];
      expect(put.viewer_id).toBe("viewer-1");
      expect(put.preferred_action).toBe("view");
    } finally {
      globalThis.fetch = original;
    }
  });
});
