import type { PermissionProfile } from "../mcp/permissions.js";

const PROFILES = new Set<PermissionProfile>(["readonly", "ops", "admin"]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type RoleMap = ReadonlyMap<string, PermissionProfile>;

/**
 * Parses USER_ROLES. Fails closed: a malformed value throws, so a typo can never
 * silently grant access. Emails are compared lower-case.
 */
export function parseRoles(raw: string | undefined): RoleMap {
  if (!raw || raw.trim() === "") {
    throw new Error("USER_ROLES is not configured.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("USER_ROLES must be a JSON object of email -> profile.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("USER_ROLES must be a JSON object of email -> profile.");
  }
  const roles = new Map<string, PermissionProfile>();
  for (const [email, profile] of Object.entries(parsed)) {
    const key = email.trim().toLowerCase();
    if (!EMAIL.test(key)) {
      throw new Error(`USER_ROLES contains an invalid email: ${email}`);
    }
    if (typeof profile !== "string" || !PROFILES.has(profile as PermissionProfile)) {
      throw new Error(`USER_ROLES has an invalid profile for ${email}; use readonly, ops or admin.`);
    }
    roles.set(key, profile as PermissionProfile);
  }
  return roles;
}

export function roleFor(roles: RoleMap, email: string | undefined | null): PermissionProfile | null {
  if (!email) return null;
  return roles.get(email.trim().toLowerCase()) ?? null;
}
