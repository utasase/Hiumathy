export function isOfficer(actorRoleId: readonly string[], officerRoleId: string): boolean {
  return actorRoleId.includes(officerRoleId);
}
