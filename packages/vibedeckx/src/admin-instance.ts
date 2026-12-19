import os from "os";
import { readPackageVersion } from "./utils/package-version.js";

/**
 * Version of the /api/admin/* response contract. The operator console lives in
 * a separate (private) repo and cannot share types with this one, so the
 * contract is additive-only: new fields are fine, renaming/removing/changing a
 * field's meaning bumps this number.
 */
export const ADMIN_API_VERSION = 1;

const STARTED_AT = new Date().toISOString();

export interface AdminInstanceInfo {
  api_version: number;
  /** VIBEDECKX_INSTANCE_ID, else the hostname (a container id under Docker — changes per deploy). */
  instance_id: string;
  version: string;
  ui_build_id: string | null;
  started_at: string;
}

/** Identity block stamped on every /api/admin/* response so an aggregator can tell instances apart. */
export function adminInstanceInfo(uiBuildId: string | undefined): AdminInstanceInfo {
  return {
    api_version: ADMIN_API_VERSION,
    instance_id: process.env.VIBEDECKX_INSTANCE_ID?.trim() || os.hostname(),
    version: readPackageVersion(),
    ui_build_id: uiBuildId ?? null,
    started_at: STARTED_AT,
  };
}
