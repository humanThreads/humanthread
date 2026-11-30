import { compareSemVer, parseSemVer } from "../packs/semver";
import { isGatewayRelease, type GatewayRelease, type VersionChannel } from "./preflight";

/** 通道内按 SemVer 从高到低排序，只返回通过发布物校验的版本。 */
export function selectChannelRelease(
  releases: readonly GatewayRelease[],
  channel: VersionChannel,
): GatewayRelease | null {
  const candidates = releases
    .filter((release) => release.channel === channel && isGatewayRelease(release))
    .sort((left, right) => compareSemVer(parseSemVer(right.version)!, parseSemVer(left.version)!));
  return candidates[0] ?? null;
}

export type ResolveUpgradeResult =
  | { ok: true; release: GatewayRelease }
  | { ok: false; code: "upgrade_invalid_current_version" | "upgrade_release_not_found"
      | "upgrade_already_current" | "upgrade_downgrade_blocked" };

export function resolveUpgradeRelease(input: {
  currentVersion: string;
  releases: readonly GatewayRelease[];
  channel: VersionChannel;
}): ResolveUpgradeResult {
  const current = parseSemVer(input.currentVersion);
  if (!current) return { ok: false, code: "upgrade_invalid_current_version" };
  const target = selectChannelRelease(input.releases, input.channel);
  if (!target) return { ok: false, code: "upgrade_release_not_found" };
  const comparison = compareSemVer(parseSemVer(target.version)!, current);
  if (comparison === 0) return { ok: false, code: "upgrade_already_current" };
  if (comparison < 0) return { ok: false, code: "upgrade_downgrade_blocked" };
  return { ok: true, release: target };
}
