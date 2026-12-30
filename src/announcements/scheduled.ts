// One scheduled post per draft at a time, so a restart can never add it twice.
export const scheduledPostKey = (draftRowId: number): string => `announcement:${draftRowId}`;
