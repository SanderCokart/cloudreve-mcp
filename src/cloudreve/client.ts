import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AuthManager } from "../oauth/flow.js";
import type { AppConfig } from "../config.js";
import { baseName, joinPath, parentPath, toFileUri, uriToPath } from "./uri.js";
import type {
  ApiEnvelope,
  FileResponse,
  FileURLResponse,
  ListResponse,
  UploadCredential,
} from "./types.js";
import { FileType } from "./types.js";
import { defaultSharePermissions, type PermissionSetting } from "./permissions.js";

export type { PermissionSetting };

export class CloudreveApiError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
    public readonly correlationId?: string,
  ) {
    super(message);
    this.name = "CloudreveApiError";
  }
}

export class CloudreveClient {
  constructor(
    private readonly cfg: AppConfig,
    private readonly auth: AuthManager,
  ) {}

  private async request<T>(
    method: string,
    apiPath: string,
    opts: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      rawBody?: Buffer | Uint8Array | string;
      headers?: Record<string, string>;
      expectJson?: boolean;
    } = {},
  ): Promise<T> {
    const token = await this.auth.getAccessToken();
    const url = new URL(
      apiPath.startsWith("http")
        ? apiPath
        : `${this.cfg.apiBase}/${apiPath.replace(/^\//, "")}`,
    );
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v === undefined) continue;
        url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...(opts.headers || {}),
    };

    let body: Buffer | Uint8Array | string | undefined = opts.rawBody;
    if (opts.body !== undefined) {
      headers["Content-Type"] = headers["Content-Type"] || "application/json";
      body = JSON.stringify(opts.body);
    }

    const res = await fetch(url, { method, headers, body });
    const expectJson = opts.expectJson !== false;
    if (!expectJson) {
      if (!res.ok) {
        throw new CloudreveApiError(`HTTP ${res.status} @ ${url}`);
      }
      return res as unknown as T;
    }

    const text = await res.text();
    let envelope: ApiEnvelope<T>;
    try {
      envelope = JSON.parse(text) as ApiEnvelope<T>;
    } catch {
      throw new CloudreveApiError(
        `Invalid JSON from ${method} ${url}: ${text.slice(0, 200)}`,
      );
    }

    if (envelope.code !== 0) {
      throw new CloudreveApiError(
        `${envelope.code}: ${envelope.msg || envelope.error || "unknown error"}`,
        envelope.code,
        envelope.correlation_id,
      );
    }
    return envelope.data as T;
  }

  /**
   * Raw authenticated API call (path relative to /api/v4, or absolute URL).
   * Powers the execute sandbox's api() escape hatch; admin gating is
   * enforced by the caller (see tools/execute.ts).
   */
  async api<T = unknown>(
    method: string,
    apiPath: string,
    opts: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
    } = {},
  ): Promise<T> {
    return this.request<T>(method, apiPath, opts);
  }

  // ---------- Listing / info ----------

  async list(
    pathOrUri = "/",
    page = 0,
    pageSize = 50,
    opts: { orderBy?: string; nextToken?: string } = {},
  ): Promise<ListResponse> {
    const uri = toFileUri(pathOrUri);
    return this.request<ListResponse>("GET", "/file", {
      query: { uri, page, page_size: pageSize, order_by: opts.orderBy, next_page_token: opts.nextToken },
    });
  }

  /**
   * Search files via list-by-URI query conditions.
   * @see https://docs.cloudreve.org/en/api/file-uri (Query - Search Conditions)
   * Note: `category` overrides all other conditions server-side.
   */
  async searchFiles(opts: {
    path?: string;
    name?: string;
    names?: string[];
    nameOpOr?: boolean;
    caseFolding?: boolean;
    category?: string;
    type?: string;
    sizeGte?: number;
    sizeLte?: number;
    createdGte?: number;
    createdLte?: number;
    updatedGte?: number;
    updatedLte?: number;
    meta?: Record<string, string>;
    exactMeta?: Record<string, string>;
    page?: number;
    pageSize?: number;
    orderBy?: string;
  } = {}): Promise<ListResponse> {
    const base = toFileUri(opts.path || "/");
    const q = new URLSearchParams();
    const names = opts.names ?? (opts.name ? [opts.name] : []);
    for (const n of names) q.append("name", n);
    if (opts.nameOpOr) q.set("name_op_or", "true");
    if (opts.caseFolding) q.set("case_folding", "true");
    if (opts.category) q.set("category", opts.category);
    if (opts.type) q.set("type", opts.type);
    if (opts.sizeGte) q.set("size_gte", String(opts.sizeGte));
    if (opts.sizeLte) q.set("size_lte", String(opts.sizeLte));
    if (opts.createdGte) q.set("created_gte", String(opts.createdGte));
    if (opts.createdLte) q.set("created_lte", String(opts.createdLte));
    if (opts.updatedGte) q.set("updated_gte", String(opts.updatedGte));
    if (opts.updatedLte) q.set("updated_lte", String(opts.updatedLte));
    for (const [k, v] of Object.entries(opts.meta ?? {})) q.set(`meta_${k}`, v);
    for (const [k, v] of Object.entries(opts.exactMeta ?? {})) q.set(`exact_meta_${k}`, v);
    const qs = q.toString();
    const uri = qs ? `${base}?${qs}` : base;
    return this.request<ListResponse>("GET", "/file", {
      query: { uri, page: opts.page ?? 0, page_size: opts.pageSize ?? 50, order_by: opts.orderBy },
    });
  }

  async getInfo(opts: {
    uri?: string;
    id?: string;
    extended?: boolean;
  }): Promise<FileResponse> {
    return this.request<FileResponse>("GET", "/file/info", {
      query: {
        uri: opts.uri,
        id: opts.id,
        extended: opts.extended ? "true" : undefined,
      },
    });
  }

  async getId(
    filePath: string,
  ): Promise<{ id: string; type: "file" | "folder"; path: string; name: string }> {
    const uri = toFileUri(filePath);
    // Prefer direct info by URI
    try {
      const info = await this.getInfo({ uri });
      return {
        id: info.id,
        type: info.type === FileType.folder ? "folder" : "file",
        path: info.path || uri,
        name: info.name,
      };
    } catch {
      // Fall back to listing parent
      const display = uriToPath(uri);
      const parent = parentPath(display);
      const name = baseName(display);
      const listing = await this.list(parent);
      const found = (listing.files || []).find((f) => f.name === name);
      if (!found) throw new CloudreveApiError(`File not found: ${filePath}`, 40044);
      return {
        id: found.id,
        type: found.type === FileType.folder ? "folder" : "file",
        path: found.path,
        name: found.name,
      };
    }
  }

  // ---------- Mutations ----------

  async createDirectory(dirPath: string): Promise<FileResponse> {
    const uri = toFileUri(dirPath);
    return this.request<FileResponse>("POST", "/file/create", {
      body: { uri, type: "folder", err_on_conflict: false },
    });
  }

  async rename(filePathOrUri: string, newName: string): Promise<FileResponse> {
    const uri = toFileUri(filePathOrUri);
    return this.request<FileResponse>("POST", "/file/rename", {
      body: { uri, new_name: newName },
    });
  }

  async move(sourcePath: string | string[], destinationDir: string): Promise<void> {
    const sources = Array.isArray(sourcePath) ? sourcePath : [sourcePath];
    await this.request<void>("POST", "/file/move", {
      body: {
        uris: sources.map((s) => toFileUri(s)),
        dst: toFileUri(destinationDir),
        copy: false,
      },
    });
  }

  async copy(sourcePath: string | string[], destinationDir: string): Promise<void> {
    const sources = Array.isArray(sourcePath) ? sourcePath : [sourcePath];
    await this.request<void>("POST", "/file/move", {
      body: {
        uris: sources.map((s) => toFileUri(s)),
        dst: toFileUri(destinationDir),
        copy: true,
      },
    });
  }

  async delete(
    paths: string | string[],
    opts: { unlink?: boolean; skipSoftDelete?: boolean } = {},
  ): Promise<void> {
    const list = Array.isArray(paths) ? paths : [paths];
    await this.request<void>("DELETE", "/file", {
      body: {
        uris: list.map((p) => toFileUri(p)),
        unlink: opts.unlink ?? false,
        skip_soft_delete: opts.skipSoftDelete ?? false,
      },
    });
  }

  // ---------- URLs / share ----------

  async getDownloadUrl(filePathOrUri: string): Promise<string> {
    const data = await this.request<FileURLResponse>("POST", "/file/url", {
      body: {
        uris: [toFileUri(filePathOrUri)],
        download: true,
      },
    });
    const url = data?.urls?.[0]?.url;
    if (!url) throw new CloudreveApiError("No download URL returned");
    return this.absUrl(url);
  }

  async getSourceUrl(filePathOrUri: string): Promise<string> {
    // Direct / source links (PUT /file/source per official API)
    const data = await this.request<{ links?: Array<{ link: string; file_url?: string }> } | Array<{ link: string }>>(
      "PUT",
      "/file/source",
      { body: { uris: [toFileUri(filePathOrUri)] } },
    );
    if (Array.isArray(data)) {
      const link = data[0]?.link;
      if (!link) throw new CloudreveApiError("No source URL returned");
      return this.absUrl(link);
    }
    const link = data?.links?.[0]?.link;
    if (!link) throw new CloudreveApiError("No source URL returned");
    return this.absUrl(link);
  }

  async createDirectLinks(uris: string[]): Promise<unknown> {
    return this.request("PUT", "/file/source", {
      body: { uris: uris.map((u) => toFileUri(u)) },
    });
  }

  async deleteDirectLink(id: string): Promise<unknown> {
    return this.request("DELETE", `/file/source/${id}`);
  }

  async getShareUrl(
    filePathOrUri: string,
    opts: {
      downloads?: number;
      expire?: number;
      password?: string;
      is_private?: boolean;
      share_view?: boolean;
      show_readme?: boolean;
      permissions?: PermissionSetting;
      price?: number;
    } = {},
  ): Promise<unknown> {
    // Official API: PUT /share, `permissions` required (mandatory on Pro).
    return this.request("PUT", "/share", {
      body: {
        uri: toFileUri(filePathOrUri),
        permissions: opts.permissions ?? defaultSharePermissions(),
        downloads: opts.downloads,
        expire: opts.expire,
        password: opts.password,
        is_private: opts.is_private ?? Boolean(opts.password),
        share_view: opts.share_view ?? true,
        show_readme: opts.show_readme,
        price: opts.price,
      },
    });
  }

  async listMyShares(opts: { pageSize?: number; orderBy?: string; orderDirection?: string; nextToken?: string } = {}): Promise<unknown> {
    return this.request("GET", "/share", {
      query: { page_size: Math.max(10, opts.pageSize ?? 50), order_by: opts.orderBy, order_direction: opts.orderDirection, next_page_token: opts.nextToken },
    });
  }

  async getShareInfo(id: string): Promise<unknown> {
    return this.request("GET", `/share/info/${id}`);
  }

  async editShare(id: string, body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", `/share/${id}`, { body });
  }

  async deleteShare(id: string): Promise<unknown> {
    return this.request("DELETE", `/share/${id}`);
  }

  async listUserShares(userId: string, opts: { pageSize?: number; orderBy?: string; orderDirection?: string; nextToken?: string } = {}): Promise<unknown> {
    return this.request("GET", `/user/shares/${userId}`, {
      query: { page_size: Math.max(10, opts.pageSize ?? 50), order_by: opts.orderBy, order_direction: opts.orderDirection, next_page_token: opts.nextToken },
    });
  }

  // ---------- Download / upload ----------

  async downloadToFile(filePathOrUri: string, destPath: string): Promise<string> {
    const url = await this.getDownloadUrl(filePathOrUri);
    const token = await this.auth.getAccessToken();
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "follow",
    });
    if (!res.ok) {
      throw new CloudreveApiError(
        `Download failed: HTTP ${res.status} for ${url}`,
      );
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    if (res.body) {
      // Stream to disk instead of buffering the whole file in memory.
      await pipeline(Readable.fromWeb(res.body as never), fs.createWriteStream(destPath));
    } else {
      fs.writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
    }
    return destPath;
  }

  /**
   * Upload a local file to a remote path that includes the filename
   * (e.g. `/docs/report.pdf`). Uses upload session + local/relay chunk upload.
   */
  async upload(remotePathWithName: string, localFilePath: string): Promise<void> {
    if (!fs.existsSync(localFilePath) || !fs.statSync(localFilePath).isFile()) {
      throw new Error(`Local file not found: ${localFilePath}`);
    }
    const stat = fs.statSync(localFilePath);
    const remoteUri = toFileUri(remotePathWithName);

    // Resolve storage policy from parent directory listing
    const display = uriToPath(remoteUri);
    const parent = parentPath(display);
    const listing = await this.list(parent);
    const policyId = listing.storage_policy?.id;
    if (!policyId) {
      throw new CloudreveApiError(
        "Could not determine storage policy for upload target directory",
      );
    }

    const session = await this.request<UploadCredential>("PUT", "/file/upload", {
      body: {
        uri: remoteUri,
        size: stat.size,
        policy_id: policyId,
        last_modified: Math.floor(stat.mtimeMs),
        mime_type: "",
      },
    });

    const policyType = session.storage_policy?.type || listing.storage_policy?.type || "local";
    const relay = session.storage_policy?.relay ?? listing.storage_policy?.relay;
    const chunkSize = session.chunk_size || stat.size || 1;
    const totalChunks = Math.max(1, Math.ceil(stat.size / chunkSize));
    // Read one chunk at a time from disk instead of the whole file.
    const fd = fs.openSync(localFilePath, "r");
    const readChunk = (index: number): Buffer => {
      const start = index * chunkSize;
      const len = Math.max(0, Math.min(chunkSize, stat.size - start));
      const buf = Buffer.alloc(len);
      if (len > 0) fs.readSync(fd, buf, 0, len, start);
      return buf;
    };

    try {
      if (policyType === "local" || relay) {
        for (let i = 0; i < totalChunks; i++) {
          const chunk = readChunk(i);
          await this.request("POST", `/file/upload/${session.session_id}/${i}`, {
            rawBody: chunk,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(chunk.length),
            },
            expectJson: true,
          });
        }
        return;
      }

      if (policyType === "onedrive") {
        const uploadUrl = session.upload_urls?.[0];
        if (!uploadUrl) throw new CloudreveApiError("Missing OneDrive upload URL");
        for (let i = 0; i < totalChunks; i++) {
          const start = i * chunkSize;
          const chunk = readChunk(i);
          const end = start + chunk.length - 1;
          const put = await fetch(uploadUrl, {
            method: "PUT",
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            },
            body: chunk,
          });
          if (!put.ok && put.status !== 202 && put.status !== 201) {
            throw new CloudreveApiError(
              `OneDrive chunk upload failed: HTTP ${put.status}`,
            );
          }
        }
        await this.request("POST", `/callback/onedrive/${session.session_id}`, {
          body: {},
        });
        return;
      }

      // Generic pre-signed URL chunk upload (S3/COS/OSS/OBS with relay false)
      if (session.upload_urls && session.upload_urls.length > 0) {
        for (let i = 0; i < totalChunks; i++) {
          const chunk = readChunk(i);
          const uploadUrl =
            session.upload_urls[i] || session.upload_urls[0];
          if (!uploadUrl) throw new CloudreveApiError("Missing upload URL for chunk");
          const put = await fetch(uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: chunk,
          });
          if (!put.ok && put.status !== 200 && put.status !== 201 && put.status !== 204) {
            throw new CloudreveApiError(
              `Chunk upload failed: HTTP ${put.status} @ ${uploadUrl}`,
            );
          }
        }
        await this.completeObjectUpload(policyType, session);
        return;
      }
    } finally {
      fs.closeSync(fd);
    }

    throw new CloudreveApiError(
      `Storage policy ${JSON.stringify(policyType)} upload is not supported by this MCP yet. Enable relay or use local storage.`,
    );
  }

  /** Small-file helper: PUT file content in one request. */
  async uploadContent(remotePathWithName: string, content: Buffer | string): Promise<void> {
    const uri = toFileUri(remotePathWithName);
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    await this.request("PUT", "/file/content", {
      query: { uri },
      rawBody: buf,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.length),
      },
    });
  }

  /**
   * Notify Cloudreve that a pre-signed chunk upload finished.
   * Best-effort for object-storage policies: callback path/body shapes vary
   * by policy type, and some deployments need the session's completeURL.
   */
  async completeObjectUpload(policyType: string, session: UploadCredential): Promise<void> {
    const kind = String(policyType).toLowerCase();
    const body: Record<string, unknown> = {};
    if (session.uploadID) body.upload_id = session.uploadID;
    if (session.callback) body.callback = session.callback;
    const callbackPath =
      kind === "s3" ? "s3"
      : kind === "cos" ? "cos"
      : kind === "obs" ? "obs"
      : kind === "onedrive" ? "onedrive"
      : null;
    try {
      if (callbackPath) {
        await this.request("POST", `/callback/${callbackPath}/${session.session_id}`, { body });
        return;
      }
      if (session.completeURL) {
        await fetch(session.completeURL, { method: "POST" });
      }
    } catch {
      // Best-effort: object-storage finalize semantics differ per deployment.
      // Local/relay uploads (the fully supported path) never reach here.
    }
  }

  async deleteUploadSession(sessionId: string): Promise<unknown> {
    return this.request("DELETE", "/file/upload", { query: { session_id: sessionId } });
  }

  // ---------- File extras (trash, archive, metadata, ...) ----------

  async listTrash(page = 0, pageSize = 50): Promise<ListResponse> {
    return this.list("cloudreve://trash", page, pageSize);
  }

  async restoreFiles(uris: string[]): Promise<unknown> {
    return this.request("POST", "/file/restore", { body: { uris } });
  }

  /** Resolve names/ids/paths against the trash listing, then restore. */
  async restoreFromTrash(namesOrIdsOrUris: string[]): Promise<{ restored: string[]; uris: string[] }> {
    const trash = await this.listTrash(0, 500);
    const files = trash.files || [];
    const uris: string[] = [];
    const restored: string[] = [];
    for (const item of namesOrIdsOrUris) {
      if (item.startsWith("cloudreve://trash")) {
        uris.push(item); restored.push(item); continue;
      }
      const found = files.find(
        (f) => f.id === item || f.name === item || f.path === item || `${f.path}/${f.name}` === item.replace(/^\//, ""),
      );
      if (!found) throw new CloudreveApiError(`Trash item not found: ${item}`, 404);
      // Trash URIs embed the entity UUID from `path`, not the short file id
      // (cloudreve://trash/<uuid>); using the short id fails to resolve.
      const uri =
        found.path && found.path.startsWith("cloudreve://trash/")
          ? found.path
          : `cloudreve://trash/${found.id}`;
      uris.push(uri); restored.push(found.name);
    }
    if (uris.length) await this.restoreFiles(uris);
    return { restored, uris };
  }

  async getThumbnailUrl(filePathOrUri: string): Promise<unknown> {
    return this.request("GET", "/file/thumb", { query: { uri: toFileUri(filePathOrUri) } });
  }

  async getArchiveContents(filePathOrUri: string, opts: { entity?: string; textEncoding?: string } = {}): Promise<unknown> {
    return this.request("GET", "/file/archive", {
      query: { uri: toFileUri(filePathOrUri), entity: opts.entity, text_encoding: opts.textEncoding },
    });
  }

  async listActivities(opts: { uri?: string; id?: string; pageSize?: number; orderDirection?: string; nextPageToken?: string; filter?: string } = {}): Promise<unknown> {
    return this.request("GET", "/file/activities", {
      query: {
        uri: opts.uri ? toFileUri(opts.uri) : undefined,
        id: opts.id,
        page_size: opts.pageSize,
        order_direction: opts.orderDirection,
        next_page_token: opts.nextPageToken,
        filter: opts.filter,
      },
    });
  }

  async patchMetadata(uris: string[], patches: Array<{ key: string; value?: string | null; remove?: boolean }>): Promise<unknown> {
    return this.request("PATCH", "/file/metadata", {
      body: { uris: uris.map((u) => toFileUri(u)), patches },
    });
  }

  async mountStoragePolicy(folderPath: string, policyId: string): Promise<unknown> {
    return this.request("PATCH", "/file/policy", {
      body: { uri: toFileUri(folderPath), policy_id: policyId },
    });
  }

  async updateViewSetting(folderPath: string, view: unknown): Promise<unknown> {
    // ExplorerView validation is strict: page_size>=50, gallery_width 50..500,
    // and list views expect order/columns. Merge documented defaults under
    // the caller's partial view (verified live on 4.15.0).
    const fullView =
      view && typeof view === "object"
        ? {
            page_size: 50,
            gallery_width: 200,
            order: "updated_at",
            order_direction: "desc",
            view: "list",
            thumbnail: true,
            columns: [{ type: 0 }, { type: 2 }],
            ...(view as Record<string, unknown>),
          }
        : view;
    return this.request("PATCH", "/file/view", {
      body: { uri: toFileUri(folderPath), view: fullView },
    });
  }

  async setPermission(uris: string[], setting: PermissionSetting): Promise<unknown> {
    return this.request("POST", "/file/permission", {
      body: { uris: uris.map((u) => toFileUri(u)), setting },
    });
  }

  async deletePermission(uris: string[]): Promise<unknown> {
    return this.request("DELETE", "/file/permission", {
      body: { uris: uris.map((u) => toFileUri(u)) },
    });
  }

  async pinToSidebar(uri: string, name?: string): Promise<unknown> {
    return this.request("PUT", "/file/pin", { body: { uri: toFileUri(uri), name } });
  }

  async unpin(uriOrName: string): Promise<unknown> {
    return this.request("DELETE", "/file/pin", { body: { uri: toFileUri(uriOrName) } });
  }

  async setCurrentVersion(filePathOrUri: string, version: string): Promise<unknown> {
    return this.request("POST", "/file/version/current", {
      body: { uri: toFileUri(filePathOrUri), version },
    });
  }

  async deleteVersion(filePathOrUri: string, version: string): Promise<unknown> {
    return this.request("DELETE", "/file/version", {
      query: { uri: toFileUri(filePathOrUri), version },
    });
  }

  async forceUnlock(tokens: string[]): Promise<unknown> {
    // Body is {tokens} only; lock tokens come from lock-conflict errors.
    return this.request("DELETE", "/file/lock", { body: { tokens } });
  }

  private findFirstViewerId(node: unknown, depth = 0): string | undefined {
    if (!node || typeof node !== "object" || depth > 5) return undefined;
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.file_viewers) && obj.file_viewers.length > 0) {
      const first = obj.file_viewers[0] as unknown;
      if (typeof first === "string") return first;
      if (first && typeof first === "object") {
        const rec = first as Record<string, unknown>;
        const id = rec.id || rec.viewer_id || rec.name;
        if (typeof id === "string") return id;
      }
    }
    for (const v of Object.values(obj)) {
      const found = this.findFirstViewerId(v, depth + 1);
      if (found) return found;
    }
    return undefined;
  }

  async createViewerSession(
    filePathOrUri: string,
    opts: { version?: string; viewerId?: string; preferredAction?: string } = {},
  ): Promise<unknown> {
    let viewerId = opts.viewerId;
    if (!viewerId) {
      try {
        viewerId = this.findFirstViewerId(await this.siteSettings("explorer"));
      } catch {
        // Site-settings route varies by server version; explicit viewerId wins.
      }
    }
    return this.request("PUT", "/file/viewerSession", {
      body: {
        uri: toFileUri(filePathOrUri),
        version: opts.version,
        viewer_id: viewerId,
        preferred_action: opts.preferredAction ?? "view",
      },
    });
  }

  // ---------- Workflow (async tasks) ----------

  async listTasks(category = "general", pageSize = 20, nextToken?: string): Promise<unknown> {
    return this.request("GET", "/workflow", {
      query: { category, page_size: Math.max(10, pageSize), next_page_token: nextToken },
    });
  }

  async taskProgress(id: string): Promise<unknown> {
    return this.request("GET", `/workflow/progress/${id}`);
  }

  async createArchive(opts: { src: string[]; dst: string; password?: string; preferredNodeId?: string; fileMask?: string[] }): Promise<unknown> {
    return this.request("POST", "/workflow/archive", {
      body: {
        src: opts.src.map((u) => toFileUri(u)),
        dst: toFileUri(opts.dst),
        password: opts.password,
        preferred_node_id: opts.preferredNodeId,
        file_mask: opts.fileMask,
      },
    });
  }

  async extractArchive(opts: { src: string; dst?: string; password?: string; encoding?: string; preferredNodeId?: string; fileMask?: string[] }): Promise<unknown> {
    return this.request("POST", "/workflow/extract", {
      body: {
        src: [toFileUri(opts.src)],
        dst: opts.dst ? toFileUri(opts.dst) : undefined,
        password: opts.password,
        encoding: opts.encoding,
        preferred_node_id: opts.preferredNodeId,
        file_mask: opts.fileMask,
      },
    });
  }

  async relocateStoragePolicy(src: string[], dstPolicyId: string): Promise<unknown> {
    const body = { src: src.map((u) => toFileUri(u)), dst_policy_id: dstPolicyId };
    try {
      // Documented (Apifox) route spelling:
      return await this.request("POST", "/workflow/reloacte", { body });
    } catch (e) {
      // Only fall back on route-not-found; surface validation errors as-is.
      const msg = e instanceof Error ? e.message : String(e);
      if (!/404|Invalid JSON/.test(msg)) throw e;
      return this.request("POST", "/workflow/relocate", { body });
    }
  }

  async createRemoteDownload(opts: { dst: string; src?: string[]; srcFile?: string; preferredNodeId?: string }): Promise<unknown> {
    return this.request("POST", "/workflow/download", {
      body: {
        dst: toFileUri(opts.dst),
        src: opts.src,
        src_file: opts.srcFile ? toFileUri(opts.srcFile) : undefined,
        preferred_node_id: opts.preferredNodeId,
      },
    });
  }

  async selectRemoteDownloadFiles(taskId: string, body: unknown): Promise<unknown> {
    return this.request("PATCH", `/workflow/download/${taskId}`, { body });
  }

  async cancelRemoteDownload(taskId: string): Promise<unknown> {
    return this.request("DELETE", `/workflow/download/${taskId}`);
  }

  // ---------- User / site / session ----------

  async userInfo(): Promise<unknown> {
    // OpenID userinfo returns flat claims, not the {code,data} envelope.
    const token = await this.auth.getAccessToken();
    const res = await fetch(this.cfg.userInfoEndpoint, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new CloudreveApiError(`Invalid JSON from userinfo endpoint: ${text.slice(0, 200)}`);
    }
    if (!res.ok) {
      const msg = (json as { error?: string; msg?: string })?.error || (json as { msg?: string })?.msg;
      throw new CloudreveApiError(`HTTP ${res.status} @ userinfo endpoint: ${msg || text.slice(0, 200)}`);
    }
    const envelope = json as { code?: number; data?: unknown };
    if (typeof envelope.code === "number" && envelope.code === 0 && envelope.data !== undefined) {
      return envelope.data;
    }
    return json;
  }

  async getUser(userId: string): Promise<unknown> {
    return this.request("GET", `/user/info/${userId}`);
  }

  async storageCapacity(): Promise<unknown> {
    return this.request("GET", "/user/capacity");
  }

  async searchUsers(keyword: string, page = 0, pageSize = 20): Promise<unknown> {
    return this.request("GET", "/user/search", {
      query: { keywords: keyword, keyword, page, page_size: pageSize },
    });
  }

  async listStoragePolicies(): Promise<unknown> {
    return this.request("GET", "/user/setting/policies");
  }

  async listNodes(): Promise<unknown> {
    return this.request("GET", "/user/setting/nodes");
  }

  async signOut(): Promise<unknown> {
    return this.request("DELETE", "/session/token");
  }

  async revokeOAuthAuthorization(appId: string): Promise<unknown> {
    return this.request("DELETE", `/session/oauth/grant/${appId}`);
  }

  async sitePing(): Promise<unknown> {
    return this.request("GET", "/site/ping");
  }

  async siteSettings(section?: string): Promise<unknown> {
    return this.request("GET", "/site/settings", { query: { section } });
  }

  // ---------- WebDAV accounts ----------

  async listDavAccounts(opts: { pageSize?: number; nextToken?: string } = {}): Promise<unknown> {
    // page_size is required by the server (empty -> "PageSize cannot be empty").
    return this.request("GET", "/devices/dav", {
      query: { page_size: Math.max(10, opts.pageSize ?? 20), next_page_token: opts.nextToken },
    });
  }

  async createDavAccount(body: Record<string, unknown>): Promise<unknown> {
    return this.request("PUT", "/devices/dav", { body });
  }

  async updateDavAccount(id: string, body: Record<string, unknown>): Promise<unknown> {
    // Server requires uri (and name) on update; fill from the existing account.
    let merged: Record<string, unknown> = { ...body };
    if (!merged.uri || !merged.name) {
      try {
        const list = (await this.listDavAccounts()) as { accounts?: Array<Record<string, unknown>> };
        const existing = (list.accounts || []).find((a) => String(a.id) === String(id));
        if (existing) merged = { name: existing.name, uri: existing.uri, ...body };
      } catch {
        // fall through with caller body; server validation will surface
      }
    }
    return this.request("PATCH", `/devices/dav/${id}`, { body: merged });
  }

  async deleteDavAccount(id: string): Promise<unknown> {
    return this.request("DELETE", `/devices/dav/${id}`);
  }

  absUrl(maybeUrl: string): string {
    if (maybeUrl.startsWith("http://") || maybeUrl.startsWith("https://")) {
      return maybeUrl;
    }
    const u = maybeUrl.startsWith("/") ? maybeUrl : `/${maybeUrl}`;
    if (u.startsWith("/api/")) {
      return `${this.cfg.siteBase}${u}`;
    }
    return `${this.cfg.apiBase}${u}`;
  }

  /** Resolve remote filename for a URI/path. */
  async resolveRemoteFileName(filePathOrUri: string): Promise<string> {
    try {
      const info = await this.getInfo({ uri: toFileUri(filePathOrUri) });
      return info.name || baseName(uriToPath(toFileUri(filePathOrUri)));
    } catch {
      return baseName(uriToPath(toFileUri(filePathOrUri)));
    }
  }

  joinRemote(dir: string, name: string): string {
    return joinPath(dir, name);
  }
}
