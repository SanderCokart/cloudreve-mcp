/**
 * Operation registry: single source of truth for every Cloudreve operation
 * reachable through code mode (`cloudreve_execute`'s `cr.*` namespace) and
 * discoverable via `cloudreve_search`. Keeping the catalog here (server-side)
 * instead of as individual MCP tool schemas is what makes full API coverage
 * token-cheap: clients only load the slim core tools plus search/execute.
 */
import fs from "node:fs";
import path from "node:path";
import type { CloudreveClient } from "../cloudreve/client.js";
import type { CacheStore } from "../cache/store.js";
import { resolveUnderRoot } from "../cache/store.js";
import type { AppConfig } from "../config.js";
import { parentPath, toFileUri, uriToPath } from "../cloudreve/uri.js";

export interface OpCtx {
  client: CloudreveClient;
  cache: CacheStore;
  cfg: AppConfig;
}

export interface Operation {
  /** camelCase helper name exposed as cr.<name> */
  name: string;
  group: string;
  /** one-line summary, shown by search */
  summary: string;
  /** compact parameter signature, e.g. "{path, page?, pageSize?}" */
  params: string;
  /** official HTTP route, for orientation */
  http: string;
  keywords: string;
  admin?: boolean;
  run: (ctx: OpCtx, args: Record<string, unknown>) => Promise<unknown>;
}

type A = Record<string, any>;
const arr = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)];
const str = (v: unknown): string => (v == null ? "" : String(v));

export const OPERATIONS: Operation[] = [
  // ----- Files -----
  {
    name: "listFiles", group: "file", http: "GET /file",
    summary: "List a folder (or cloudreve://trash, shared_with_me)",
    params: "{path?, page?, pageSize?, orderBy?, nextToken?}",
    keywords: "list folder directory browse children",
    run: async ({ client }, a: A) => client.list(a.path ?? "/", a.page ?? 0, a.pageSize ?? 50, { orderBy: a.orderBy, nextToken: a.nextToken }),
  },
  {
    name: "searchFiles", group: "file", http: "GET /file?search",
    summary: "Search by name/size/date/type/category/metadata conditions",
    params: "{name?, names?, path?, type?, category?, sizeGte?, sizeLte?, createdGte?, createdLte?, updatedGte?, updatedLte?, caseFolding?, nameOpOr?, meta?, exactMeta?, page?, pageSize?}",
    keywords: "search find query filter name size category",
    run: async ({ client }, a: A) => client.searchFiles(a),
  },
  {
    name: "getFileInfo", group: "file", http: "GET /file/info",
    summary: "File/folder info by path or id (extended adds metadata/summary)",
    params: "{path?, id?, extended?}",
    keywords: "info properties detail metadata id",
    run: async ({ client }, a: A) => client.getInfo({ uri: a.path ? toFileUri(a.path) : a.uri, id: a.id, extended: a.extended }),
  },
  {
    name: "getFileId", group: "file", http: "GET /file/info",
    summary: "Resolve path to id/type (falls back to parent listing)",
    params: "{path}",
    keywords: "resolve id locate",
    run: async ({ client }, a: A) => client.getId(str(a.path)),
  },
  {
    name: "createDirectory", group: "file", http: "POST /file/create",
    summary: "Create a folder (ancestors auto-created)",
    params: "{path}",
    keywords: "mkdir folder new directory",
    run: async ({ client }, a: A) => client.createDirectory(str(a.path)),
  },
  {
    name: "createFile", group: "file", http: "POST /file/create",
    summary: "Create an empty file (ancestors auto-created)",
    params: "{path}",
    keywords: "touch empty new file create",
    run: async ({ client }, a: A) => client.api("POST", "/file/create", { body: { uri: toFileUri(str(a.path)), type: "file", err_on_conflict: false } }),
  },
  {
    name: "writeTextFile", group: "file", http: "PUT /file/content",
    summary: "Create or replace a file with text/Buffer content in one request",
    params: "{path, text}",
    keywords: "write text content update create file body",
    run: async ({ client }, a: A) => { await client.uploadContent(str(a.path), str(a.text ?? "")); return { ok: true, path: a.path }; },
  },
  {
    name: "renameFile", group: "file", http: "POST /file/rename",
    summary: "Rename a file or folder",
    params: "{path, newName}",
    keywords: "rename move name",
    run: async ({ client }, a: A) => client.rename(str(a.path), str(a.newName)),
  },
  {
    name: "moveFiles", group: "file", http: "POST /file/move",
    summary: "Move one or many files/folders into a destination folder",
    params: "{src: string[], dst}",
    keywords: "move relocate bulk",
    run: async ({ client }, a: A) => { await client.move(arr(a.src ?? a.path), str(a.dst)); return { ok: true }; },
  },
  {
    name: "copyFiles", group: "file", http: "POST /file/move copy=true",
    summary: "Copy one or many files/folders into a destination folder",
    params: "{src: string[], dst}",
    keywords: "copy duplicate bulk clone",
    run: async ({ client }, a: A) => { await client.copy(arr(a.src ?? a.path), str(a.dst)); return { ok: true }; },
  },
  {
    name: "deleteFiles", group: "file", http: "DELETE /file",
    summary: "Delete (soft to trash by default; unlink/skipSoftDelete for permanent)",
    params: "{paths: string[], unlink?, skipSoftDelete?}",
    keywords: "delete remove trash permanent bulk",
    run: async ({ client }, a: A) => { await client.delete(arr(a.paths ?? a.path), { unlink: a.unlink, skipSoftDelete: a.skipSoftDelete }); return { ok: true }; },
  },
  {
    name: "listTrash", group: "file", http: "GET /file trash",
    summary: "List trash bin contents (ids needed for restore)",
    params: "{page?, pageSize?}",
    keywords: "trash recycle bin deleted list",
    run: async ({ client }, a: A) => client.listTrash(a.page ?? 0, a.pageSize ?? 50),
  },
  {
    name: "restoreFiles", group: "file", http: "POST /file/restore",
    summary: "Restore trashed items by name, id, path, or cloudreve://trash URI",
    params: "{items: string[]}",
    keywords: "restore undelete trash undo recover",
    run: async ({ client }, a: A) => client.restoreFromTrash(arr(a.items ?? a.paths)),
  },
  {
    name: "getDownloadUrl", group: "file", http: "POST /file/url",
    summary: "Temporary anonymous download URL for a file",
    params: "{path}",
    keywords: "download url link get",
    run: async ({ client }, a: A) => ({ url: await client.getDownloadUrl(str(a.path)) }),
  },
  {
    name: "getThumbnailUrl", group: "file", http: "GET /file/thumb",
    summary: "Thumbnail URL for media files",
    params: "{path}",
    keywords: "thumbnail preview image thumb",
    run: async ({ client }, a: A) => client.getThumbnailUrl(str(a.path)),
  },
  {
    name: "createDirectLink", group: "file", http: "PUT /file/source",
    summary: "Create direct (source) link(s); returns link objects incl. ids",
    params: "{paths: string[]}",
    keywords: "direct link source permanent url",
    run: async ({ client }, a: A) => client.createDirectLinks(arr(a.paths ?? a.path)),
  },
  {
    name: "deleteDirectLink", group: "file", http: "DELETE /file/source/{id}",
    summary: "Delete a direct link by id (from createDirectLink result)",
    params: "{id}",
    keywords: "direct link delete revoke remove",
    run: async ({ client }, a: A) => client.deleteDirectLink(str(a.id)),
  },
  {
    name: "getSourceUrl", group: "file", http: "PUT /file/source",
    summary: "First direct/source link URL for a file",
    params: "{path}",
    keywords: "source url direct link",
    run: async ({ client }, a: A) => ({ url: await client.getSourceUrl(str(a.path)) }),
  },
  {
    name: "listArchiveContents", group: "file", http: "GET /file/archive",
    summary: "List contents of a zip/7z archive file",
    params: "{path, entity?, textEncoding?}",
    keywords: "archive zip 7z contents list browse",
    run: async ({ client }, a: A) => client.getArchiveContents(str(a.path), a),
  },
  {
    name: "listActivities", group: "file", http: "GET /file/activities",
    summary: "Activity/audit history for a file (by uri or id) [newer servers; 404 on 4.15]",
    params: "{uri?, id?, pageSize?, orderDirection?, nextPageToken?, filter?}",
    keywords: "activities audit history log events",
    run: async ({ client }, a: A) => client.listActivities(a),
  },
  {
    name: "patchMetadata", group: "file", http: "PATCH /file/metadata",
    summary: "Patch file metadata (sys:/dav:/customize:/tag: keys; value null or remove:true deletes)",
    params: "{paths: string[], patches: [{key, value?, remove?}]}",
    keywords: "metadata tags custom props patch",
    run: async ({ client }, a: A) => client.patchMetadata(arr(a.paths ?? a.path), a.patches ?? []),
  },
  {
    name: "mountStoragePolicy", group: "file", http: "PATCH /file/policy",
    summary: "Mount a storage policy on a folder (inherited by descendants) [newer servers; 404 on 4.15]",
    params: "{path, policyId}",
    keywords: "storage policy mount folder assign",
    run: async ({ client }, a: A) => client.mountStoragePolicy(str(a.path), str(a.policyId)),
  },
  {
    name: "updateViewSetting", group: "file", http: "PATCH /file/view",
    summary: "Update (or clear with null) a folder view setting",
    params: "{path, view}",
    keywords: "view setting folder display order columns",
    run: async ({ client }, a: A) => client.updateViewSetting(str(a.path), a.view ?? null),
  },
  {
    name: "setPermission", group: "file", http: "POST /file/permission",
    summary: "Set Pro permission setting on files (boolset strings per audience) [Pro edition]",
    params: "{paths: string[], setting: {anonymous?, everyone?, same_group?, other?, user_explicit?, group_explicit?}}",
    keywords: "permission sharing acl access boolset pro",
    run: async ({ client }, a: A) => client.setPermission(arr(a.paths ?? a.path), a.setting ?? {}),
  },
  {
    name: "deletePermission", group: "file", http: "DELETE /file/permission",
    summary: "Clear permission setting (inherits from parent afterwards) [Pro edition]",
    params: "{paths: string[]}",
    keywords: "permission delete clear inherit",
    run: async ({ client }, a: A) => client.deletePermission(arr(a.paths ?? a.path)),
  },
  {
    name: "pinToSidebar", group: "file", http: "PUT /file/pin",
    summary: "Pin a file/folder (or search URI) to the sidebar",
    params: "{path, name?}",
    keywords: "pin sidebar bookmark favorite",
    run: async ({ client }, a: A) => client.pinToSidebar(str(a.path), a.name),
  },
  {
    name: "unpin", group: "file", http: "DELETE /file/pin",
    summary: "Remove a sidebar pin",
    params: "{path}",
    keywords: "unpin sidebar remove bookmark",
    run: async ({ client }, a: A) => client.unpin(str(a.path)),
  },
  {
    name: "setCurrentVersion", group: "file", http: "POST /file/version/current",
    summary: "Set the current version of a versioned file",
    params: "{path, version}",
    keywords: "version history set current",
    run: async ({ client }, a: A) => client.setCurrentVersion(str(a.path), str(a.version)),
  },
  {
    name: "deleteVersion", group: "file", http: "DELETE /file/version",
    summary: "Delete one version from a file's history",
    params: "{path, version}",
    keywords: "version delete history",
    run: async ({ client }, a: A) => client.deleteVersion(str(a.path), str(a.version)),
  },
  {
    name: "forceUnlock", group: "file", http: "DELETE /file/lock",
    summary: "Force-unlock by lock tokens (from lock-conflict errors)",
    params: "{tokens: string[]}",
    keywords: "unlock lock force tokens",
    run: async ({ client }, a: A) => client.forceUnlock(arr(a.tokens ?? a.token)),
  },
  {
    name: "createViewerSession", group: "file", http: "PUT /file/viewerSession",
    summary: "Create a WOPI viewer/editor session for a file (viewerId from site settings explorer.file_viewers; auto-detected when available)",
    params: "{path, viewerId?, version?, preferredAction?}",
    keywords: "viewer wopi office edit session preview",
    run: async ({ client }, a: A) => client.createViewerSession(str(a.path), { version: a.version, viewerId: a.viewerId, preferredAction: a.preferredAction }),
  },
  {
    name: "deleteUploadSession", group: "file", http: "DELETE /file/upload",
    summary: "Abort/delete an upload session by id",
    params: "{sessionId}",
    keywords: "upload session abort cancel delete",
    run: async ({ client }, a: A) => client.deleteUploadSession(str(a.sessionId)),
  },
  {
    name: "uploadFile", group: "file", http: "PUT /file/upload + chunks",
    summary: "Upload a local file (streaming chunks; local/relay/OneDrive/object policies)",
    params: "{localPath, remotePath} (remotePath includes filename)",
    keywords: "upload put send local file",
    run: async ({ client }, a: A) => { await client.upload(str(a.remotePath), str(a.localPath)); return { ok: true }; },
  },
  {
    name: "downloadFile", group: "file", http: "POST /file/url + GET",
    summary: "Download a remote file into the download root (streaming)",
    params: "{path, localPath?} (localPath relative to download root)",
    keywords: "download save local get file",
    run: async ({ client, cfg }, a: A) => {
      const name = await client.resolveRemoteFileName(str(a.path));
      const dest = resolveUnderRoot(cfg.downloadRoot, str(a.localPath ?? ""), name);
      await client.downloadToFile(str(a.path), dest);
      return { saved_to: dest, download_root: cfg.downloadRoot };
    },
  },

  // ----- Shares -----
  {
    name: "createShare", group: "share", http: "PUT /share",
    summary: "Create a share link (Pro: permissions boolsets required, defaults read-only)",
    params: "{path, password?, expire?, downloads?, isPrivate?, shareView?, showReadme?, price?, permissions?}",
    keywords: "share link create public private password",
    run: async ({ client }, a: A) => client.getShareUrl(str(a.path), {
      password: a.password, expire: a.expire, downloads: a.downloads,
      is_private: a.isPrivate, share_view: a.shareView, show_readme: a.showReadme,
      price: a.price, permissions: a.permissions,
    }),
  },
  {
    name: "listMyShares", group: "share", http: "GET /share",
    summary: "List my share links (cursor pagination)",
    params: "{pageSize?, orderBy?, orderDirection?, nextToken?}",
    keywords: "share list mine links",
    run: async ({ client }, a: A) => client.listMyShares(a),
  },
  {
    name: "getShareInfo", group: "share", http: "GET /share/info/{id}",
    summary: "Share link info and settings by id",
    params: "{id}",
    keywords: "share info get detail",
    run: async ({ client }, a: A) => client.getShareInfo(str(a.id)),
  },
  {
    name: "editShare", group: "share", http: "POST /share/{id}",
    summary: "Edit a share link (ShareCreateService fields)",
    params: "{id, body: {permissions?, uri?, share_view?, expire?, ...}}",
    keywords: "share edit update modify",
    run: async ({ client }, a: A) => client.editShare(str(a.id), a.body ?? {}),
  },
  {
    name: "deleteShare", group: "share", http: "DELETE /share/{id}",
    summary: "Delete/revoke a share link by id",
    params: "{id}",
    keywords: "share delete revoke remove cancel",
    run: async ({ client }, a: A) => client.deleteShare(str(a.id)),
  },
  {
    name: "listUserShares", group: "share", http: "GET /user/shares/{userId}",
    summary: "List a user's public share links",
    params: "{userId, pageSize?, nextToken?}",
    keywords: "share user public list",
    run: async ({ client }, a: A) => client.listUserShares(str(a.userId), a),
  },

  // ----- Workflow / tasks -----
  {
    name: "listTasks", group: "workflow", http: "GET /workflow",
    summary: "Background tasks of current user (general|downloading|downloaded)",
    params: "{category?, pageSize?, nextToken?}",
    keywords: "tasks workflow jobs async status list",
    run: async ({ client }, a: A) => client.listTasks(a.category ?? "general", a.pageSize ?? 20, a.nextToken),
  },
  {
    name: "taskProgress", group: "workflow", http: "GET /workflow/progress/{id}",
    summary: "Realtime progress for a task id",
    params: "{id}",
    keywords: "task progress percent status",
    run: async ({ client }, a: A) => client.taskProgress(str(a.id)),
  },
  {
    name: "createArchive", group: "workflow", http: "POST /workflow/archive",
    summary: "Create an archive file from existing files (async task)",
    params: "{src: string[], dst, password?, preferredNodeId?, fileMask?}",
    keywords: "archive zip compress create workflow",
    run: async ({ client }, a: A) => client.createArchive({ src: arr(a.src), dst: str(a.dst), password: a.password, preferredNodeId: a.preferredNodeId, fileMask: a.fileMask }),
  },
  {
    name: "extractArchive", group: "workflow", http: "POST /workflow/extract",
    summary: "Extract an archive to a destination folder (async task)",
    params: "{src, dst?, password?, encoding?, preferredNodeId?, fileMask?}",
    keywords: "extract unzip decompress archive",
    run: async ({ client }, a: A) => client.extractArchive({ src: str(a.src), dst: a.dst, password: a.password, encoding: a.encoding, preferredNodeId: a.preferredNodeId, fileMask: a.fileMask }),
  },
  {
    name: "relocatePolicy", group: "workflow", http: "POST /workflow/reloacte",
    summary: "Relocate files to another storage policy (async task) [newer servers; 404 on 4.15]",
    params: "{src: string[], dstPolicyId}",
    keywords: "relocate storage policy transfer",
    run: async ({ client }, a: A) => client.relocateStoragePolicy(arr(a.src), str(a.dstPolicyId)),
  },
  {
    name: "createRemoteDownload", group: "workflow", http: "POST /workflow/download",
    summary: "Remote-download URLs/magnet links (or a torrent file) into a folder",
    params: "{dst, src?: string[], srcFile?: torrent path, preferredNodeId?}",
    keywords: "remote download torrent magnet aria2 offline",
    run: async ({ client }, a: A) => client.createRemoteDownload({ dst: str(a.dst), src: a.src, srcFile: a.srcFile, preferredNodeId: a.preferredNodeId }),
  },
  {
    name: "selectRemoteDownloadFiles", group: "workflow", http: "PATCH /workflow/download/{taskId}",
    summary: "Select/unselect files in an active torrent download task (body passthrough)",
    params: "{taskId, body}",
    keywords: "remote download select files torrent task",
    run: async ({ client }, a: A) => client.selectRemoteDownloadFiles(str(a.taskId), a.body ?? {}),
  },
  {
    name: "cancelRemoteDownload", group: "workflow", http: "DELETE /workflow/download/{taskId}",
    summary: "Cancel an ongoing remote download task",
    params: "{taskId}",
    keywords: "remote download cancel task stop",
    run: async ({ client }, a: A) => client.cancelRemoteDownload(str(a.taskId)),
  },

  // ----- User / site / session -----
  {
    name: "getProfile", group: "user", http: "GET /session/oauth/userinfo",
    summary: "Authenticated user profile (OpenID userinfo)",
    params: "{}",
    keywords: "profile me whoami userinfo account",
    run: async ({ client }) => client.userInfo(),
  },
  {
    name: "getUser", group: "user", http: "GET /user/info/{userId}",
    summary: "User info by id",
    params: "{userId}",
    keywords: "user profile lookup id",
    run: async ({ client }, a: A) => client.getUser(str(a.userId)),
  },
  {
    name: "storageCapacity", group: "user", http: "GET /user/capacity",
    summary: "Storage usage/quota summary for the authenticated user",
    params: "{}",
    keywords: "quota capacity storage usage space",
    run: async ({ client }) => client.storageCapacity(),
  },
  {
    name: "searchUsers", group: "user", http: "GET /user/search",
    summary: "Search users by name/email (for share permissions)",
    params: "{keyword, page?, pageSize?}",
    keywords: "search users find people share permission",
    run: async ({ client }, a: A) => client.searchUsers(str(a.keyword), a.page ?? 0, a.pageSize ?? 20),
  },
  {
    name: "listStoragePolicies", group: "user", http: "GET /user/setting/policies",
    summary: "Storage policies available to the authenticated user [newer servers; 404 on 4.15]",
    params: "{}",
    keywords: "storage policies list available",
    run: async ({ client }) => client.listStoragePolicies(),
  },
  {
    name: "listNodes", group: "user", http: "GET /user/setting/nodes",
    summary: "Worker nodes assigned to the user (task placement) [newer servers; 404 on 4.15]",
    params: "{}",
    keywords: "nodes workers list pro",
    run: async ({ client }) => client.listNodes(),
  },
  {
    name: "signOut", group: "session", http: "DELETE /session/token",
    summary: "Sign out server-side and revoke the refresh-token chain",
    params: "{}",
    keywords: "sign out logout revoke session",
    run: async ({ client }) => client.signOut(),
  },
  {
    name: "revokeOAuthAuthorization", group: "session", http: "DELETE /session/oauth/grant/{appId}",
    summary: "Revoke this OAuth app's authorization grant",
    params: "{appId}",
    keywords: "oauth revoke authorization grant app",
    run: async ({ client }, a: A) => client.revokeOAuthAuthorization(str(a.appId)),
  },
  {
    name: "sitePing", group: "site", http: "GET /site/ping",
    summary: "Instance version/ping",
    params: "{}",
    keywords: "ping version site instance health",
    run: async ({ client }) => client.sitePing(),
  },
  {
    name: "siteSettings", group: "site", http: "GET /site/settings",
    summary: "Public site settings, optionally one section [route varies by server version]",
    params: "{section?}",
    keywords: "site settings config public",
    run: async ({ client }, a: A) => client.siteSettings(a.section),
  },

  // ----- WebDAV accounts -----
  {
    name: "listDavAccounts", group: "dav", http: "GET /devices/dav",
    summary: "List my WebDAV accounts",
    params: "{}",
    keywords: "webdav dav accounts list devices",
    run: async ({ client }, a: A) => client.listDavAccounts({ pageSize: a.pageSize, nextToken: a.nextToken }),
  },
  {
    name: "createDavAccount", group: "dav", http: "PUT /devices/dav",
    summary: "Create a WebDAV account {name, uri, proxy?, readonly?}",
    params: "{body: {name, uri, proxy?, readonly?}}",
    keywords: "webdav dav create account",
    run: async ({ client }, a: A) => client.createDavAccount(a.body ?? a),
  },
  {
    name: "updateDavAccount", group: "dav", http: "PATCH /devices/dav/{id}",
    summary: "Update a WebDAV account",
    params: "{id, body}",
    keywords: "webdav dav update account",
    run: async ({ client }, a: A) => client.updateDavAccount(str(a.id), a.body ?? {}),
  },
  {
    name: "deleteDavAccount", group: "dav", http: "DELETE /devices/dav/{id}",
    summary: "Delete a WebDAV account",
    params: "{id}",
    keywords: "webdav dav delete account",
    run: async ({ client }, a: A) => client.deleteDavAccount(str(a.id)),
  },

  // ----- Local cache (helpers) -----
  {
    name: "cacheList", group: "cache", http: "local",
    summary: "List files in the local MCP cache",
    params: "{dir?}",
    keywords: "cache list local",
    run: async ({ cache, cfg }, a: A) => ({ cache_root: cfg.cacheRoot, entries: cache.list(str(a.dir ?? "")) }),
  },
  {
    name: "cacheWriteText", group: "cache", http: "local",
    summary: "Write a text file into the local cache; returns presigned local_uri",
    params: "{path, text}",
    keywords: "cache write text local presign",
    run: async ({ cache }, a: A) => { const abs = cache.writeText(str(a.path), str(a.text ?? "")); return { saved_to: abs, relative: a.path, presign: cache.presign(str(a.path)) }; },
  },
  {
    name: "cachePresign", group: "cache", http: "local",
    summary: "Presign a local_uri for a cache file",
    params: "{path, expireSeconds?}",
    keywords: "cache presign local_uri sign",
    run: async ({ cache }, a: A) => cache.presign(str(a.path), a.expireSeconds ?? 600),
  },
  {
    name: "downloadToCache", group: "cache", http: "POST /file/url + GET",
    summary: "Download a Cloudreve file into the local cache",
    params: "{path, cachePath?, presign?}",
    keywords: "cache download cloudreve local",
    run: async ({ client, cache }, a: A) => {
      const name = await client.resolveRemoteFileName(str(a.path));
      const rel = a.cache_path || a.cachePath || name;
      const abs = cache.resolve(rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      await client.downloadToFile(str(a.path), abs);
      const out: Record<string, unknown> = { saved_to: abs, cache_path: rel, remote_path: a.path, remote_uri: toFileUri(str(a.path)) };
      if (a.presign ?? true) out.presign = cache.presign(rel);
      return out;
    },
  },
  {
    name: "uploadFromCache", group: "cache", http: "upload session",
    summary: "Upload a local-cache file to Cloudreve",
    params: "{cachePath, remotePath} (remotePath includes filename)",
    keywords: "cache upload cloudreve local",
    run: async ({ client, cache }, a: A) => {
      const abs = cache.resolve(str(a.cachePath));
      if (!fs.existsSync(abs)) throw new Error(`Cache file not found: ${a.cachePath}`);
      await client.upload(str(a.remotePath), abs);
      return { status: "uploaded", cache_path: a.cachePath, remote_path: a.remotePath, remote_uri: toFileUri(str(a.remotePath)) };
    },
  },

  // ----- Admin (gated: CLOUDREVE_ALLOW_ADMIN=1) -----
  {
    name: "adminSummary", group: "admin", http: "GET /admin/summary", admin: true,
    summary: "Admin dashboard summary",
    params: "{}",
    keywords: "admin summary dashboard",
    run: async ({ client }) => client.api("GET", "/admin/summary"),
  },
  {
    name: "adminListUsers", group: "admin", http: "POST /admin/user", admin: true,
    summary: "Admin: list users (body passthrough: page/page_size/order_by/conditions)",
    params: "{body?}",
    keywords: "admin users list management",
    run: async ({ client }, a: A) => client.api("POST", "/admin/user", { body: a.body ?? {} }),
  },
  {
    name: "adminGetUser", group: "admin", http: "GET /admin/user/{id}", admin: true,
    summary: "Admin: get user by id",
    params: "{id}",
    keywords: "admin user get",
    run: async ({ client }, a: A) => client.api("GET", `/admin/user/${a.id}`),
  },
  {
    name: "adminListGroups", group: "admin", http: "POST /admin/group", admin: true,
    summary: "Admin: list user groups (body passthrough)",
    params: "{body?}",
    keywords: "admin groups list",
    run: async ({ client }, a: A) => client.api("POST", "/admin/group", { body: a.body ?? {} }),
  },
  {
    name: "adminListPolicies", group: "admin", http: "POST /admin/policy", admin: true,
    summary: "Admin: list storage policies (body passthrough)",
    params: "{body?}",
    keywords: "admin storage policies list",
    run: async ({ client }, a: A) => client.api("POST", "/admin/policy", { body: a.body ?? {} }),
  },
  {
    name: "adminGetSettings", group: "admin", http: "POST /admin/settings", admin: true,
    summary: "Admin: get site settings (body passthrough, e.g. {name})",
    params: "{body?}",
    keywords: "admin settings site config get",
    run: async ({ client }, a: A) => client.api("POST", "/admin/settings", { body: a.body ?? {} }),
  },
];

export function isAdminOperation(op: Operation): boolean {
  return Boolean(op.admin);
}

export function visibleOperations(includeAdmin: boolean): Operation[] {
  return includeAdmin ? OPERATIONS : OPERATIONS.filter((o) => !o.admin);
}

function camelWords(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

/** Keyword-ranked catalog search. Empty query returns the whole catalog. */
export function searchOperations(query: string, includeAdmin: boolean, limit = 25): Operation[] {
  const ops = visibleOperations(includeAdmin);
  const tokens = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return ops;
  const scored = ops.map((op) => {
    const hay = `${op.name} ${camelWords(op.name)} ${op.group} ${op.summary} ${op.keywords} ${op.http}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (op.name.toLowerCase().includes(t)) score += 3;
      if (hay.includes(t)) score += 1;
    }
    return { op, score };
  }).filter((s) => s.score > 0);
  scored.sort((x, y) => y.score - x.score || x.op.name.localeCompare(y.op.name));
  return scored.slice(0, limit).map((s) => s.op);
}

export function formatOperation(op: Operation): string {
  return `cr.${op.name}(${op.params}) — ${op.summary} [${op.http}]`;
}

export function formatCatalog(ops: Operation[]): string {
  return ops.map(formatOperation).join("\n");
}

// Re-exported for registry-internal path handling convenience.
export { parentPath, uriToPath };
