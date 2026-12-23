import type { APIInteractionGuildMember, GuildMember } from "discord.js";

// Every check takes role IDs from config (never role names), so renaming a role can't grant access.

export function isOfficer(actorRoleIds: readonly string[], officerRoleId: string): boolean {
  return actorRoleIds.includes(officerRoleId);
}

export function isHouseLeader(
  actorRoleIds: readonly string[],
  houseLeaderRoleIds: Readonly<Record<string, string>>,
  house: string,
): boolean {
  const leaderRoleId = Object.hasOwn(houseLeaderRoleIds, house)
    ? houseLeaderRoleIds[house]
    : undefined;
  return leaderRoleId !== undefined && actorRoleIds.includes(leaderRoleId);
}

// A group's lead role ID is stored with the group (#33).
export function isGroupLead(actorRoleIds: readonly string[], groupLeadRoleId: string): boolean {
  return actorRoleIds.includes(groupLeadRoleId);
}

// Nobody credited by an item (the submitter or anyone tagged on it) may approve it.
export function isCredited(actorId: string, creditedUserIds: readonly string[]): boolean {
  return creditedUserIds.includes(actorId);
}

export function canApprovePoints(
  actorId: string,
  actorRoleIds: readonly string[],
  officerRoleId: string,
  creditedUserIds: readonly string[],
): boolean {
  return isOfficer(actorRoleIds, officerRoleId) && !isCredited(actorId, creditedUserIds);
}

// An interaction's member is a cached GuildMember or, when uncached, the raw API member.
export function memberRoleIds(member: GuildMember | APIInteractionGuildMember | null): string[] {
  if (!member) return [];
  const { roles } = member;
  return Array.isArray(roles) ? roles : [...roles.cache.keys()];
}
