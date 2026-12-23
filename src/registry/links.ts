// Links between Discord accounts and paid members (#19), one account per member. The member is
// known only by their email's keyed hash.

import { eq } from "drizzle-orm";

import type { Database } from "../core/db.ts";
import { registryLinks } from "../core/schema.ts";

export type LinkResult =
  | { readonly status: "linked" | "already_linked" }
  // Another account already has this member: it is not changed.
  | { readonly status: "duplicate"; readonly linkedTo: string };

export async function findLink(
  db: Database,
  discordUserId: string,
): Promise<{ readonly linkedAt: Date } | undefined> {
  const [link] = await db
    .select({ linkedAt: registryLinks.linkedAt })
    .from(registryLinks)
    .where(eq(registryLinks.discordUserId, discordUserId));
  return link;
}

// Both columns are unique, so two accounts verifying the same email at once can't both link.
export async function linkAccount(
  db: Database,
  discordUserId: string,
  emailHash: string,
  now: Date,
): Promise<LinkResult> {
  const linked = await db
    .insert(registryLinks)
    .values({ discordUserId, emailHash, linkedAt: now })
    .onConflictDoNothing()
    .returning({ discordUserId: registryLinks.discordUserId });
  if (linked.length > 0) {
    return { status: "linked" };
  }
  const [owner] = await db
    .select({ discordUserId: registryLinks.discordUserId })
    .from(registryLinks)
    .where(eq(registryLinks.emailHash, emailHash));
  return owner && owner.discordUserId !== discordUserId
    ? { status: "duplicate", linkedTo: owner.discordUserId }
    : { status: "already_linked" };
}
