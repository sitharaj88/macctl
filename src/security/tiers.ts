/**
 * Permission tiers gate which tool groups are exposed to the MCP client.
 * A tool registered under a disabled tier is never advertised in `tools/list` —
 * this is an allowlist, not a runtime check.
 */

export const TIERS = ["observe", "interact", "filesystem", "manage", "shell"] as const;

export type Tier = (typeof TIERS)[number];

export const PROFILES = ["readonly", "standard", "full"] as const;

export type Profile = (typeof PROFILES)[number];

/** Tiers enabled by each named profile. `MACCTL_TIERS` overrides this entirely when set. */
export const PROFILE_TIERS: Record<Profile, readonly Tier[]> = {
  readonly: ["observe"],
  standard: ["observe", "interact", "filesystem"],
  full: [...TIERS],
};

export function isTier(value: string): value is Tier {
  return (TIERS as readonly string[]).includes(value);
}

export function isProfile(value: string): value is Profile {
  return (PROFILES as readonly string[]).includes(value);
}

/** Resolve the effective set of enabled tiers for a given profile + optional override list. */
export function resolveTiers(profile: Profile, overrideList: readonly Tier[] | undefined): Set<Tier> {
  const tiers = overrideList && overrideList.length > 0 ? overrideList : PROFILE_TIERS[profile];
  return new Set(tiers);
}

export function isTierEnabled(enabled: ReadonlySet<Tier>, tier: Tier): boolean {
  return enabled.has(tier);
}
