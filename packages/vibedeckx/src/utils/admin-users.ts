/**
 * Hosted-mode operator identity. `VIBEDECKX_ADMIN_USER_IDS` is a comma-separated
 * list of Clerk user ids allowed to change server-wide settings from the UI
 * (currently: the platform AI Chat model). Read on every call so a redeploy
 * with a new list takes effect without code changes, and tests can set it.
 *
 * Only meaningful under `--auth`: in solo/no-auth mode the single user already
 * owns everything and nothing consults this.
 */
export function adminUserIds(raw: string | undefined = process.env.VIBEDECKX_ADMIN_USER_IDS): Set<string> {
  const ids = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const id = part.trim();
    if (id) ids.add(id);
  }
  return ids;
}

export function isAdminUser(userId: string | null | undefined): boolean {
  if (!userId) return false;
  return adminUserIds().has(userId);
}
