/**
 * Cloudreve boolset encoding and share/file permission presets.
 * @see https://docs.cloudreve.org/en/api/boolset
 *
 * Bit n is stored in byte floor(n/8), bit n%8 (LSB-first), then base64.
 * File permission flags: 0=Read, 1=Update, 2=Create, 3=Delete, 4=Share, 5=List.
 */
export function encodeBoolset(flags: number[]): string {
  if (flags.length === 0) return Buffer.from([0]).toString("base64");
  const max = Math.max(...flags);
  const bytes = Buffer.alloc(Math.floor(max / 8) + 1, 0);
  for (const f of flags) {
    bytes[Math.floor(f / 8)] |= 1 << (f % 8);
  }
  return bytes.toString("base64");
}

export const Perm = {
  read: 0,
  update: 1,
  create: 2,
  delete: 3,
  share: 4,
  list: 5,
} as const;

/** Read-only permission (bit 0) — the value used in official API examples ("AQ=="). */
export const PERM_READ_ONLY = encodeBoolset([Perm.read]);
/** Read + list (bits 0 and 5) for browsing shared folders. */
export const PERM_READ_LIST = encodeBoolset([Perm.read, Perm.list]);

export interface PermissionSetting {
  user_explicit?: Record<string, string>;
  group_explicit?: Record<string, string>;
  same_group?: string;
  other?: string;
  anonymous?: string;
  everyone?: string;
}

/**
 * Default share permissions: read-only for every audience.
 * Matches the documented examples; password/private handling is separate (is_private/password).
 */
export function defaultSharePermissions(): PermissionSetting {
  return {
    anonymous: PERM_READ_ONLY,
    everyone: PERM_READ_ONLY,
    same_group: PERM_READ_ONLY,
    other: PERM_READ_ONLY,
  };
}
