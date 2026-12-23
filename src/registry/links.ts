// Links between Discord accounts and paid members (#19), one account per member. The member is
// known only by their email's keyed hash.

import { eq } from "drizzle-orm";

import type { Database } from "../core/db.ts";
import { registryLinks } from "../core/schema.ts";

export type LinkResult =
  | { readonly status: "linked" }
  // Another account already has this member: it is not changed.
  | { readonly status: "duplicate"; readonly linkedTo: string };

export interface Link {
  readonly emailHash: string;
  readonly linkedAt: Date;
}

export async function findLink(db: Database, discordUserId: string): Promise<Link | undefined> {
  const [link] = await db
    .select({ emailHash: registryLinks.emailHash, linkedAt: registryLinks.linkedAt })
    .from(registryLinks)
    .where(eq(registryLinks.discordUserId, discordUserId));
  return link;
}

// Links the account, replacing any earlier link it had, e.g. a lapsed member's old email. The
// email column is unique, so if two accounts verify the same email at once the second insert
// fails instead of linking.
export async function linkAccount(
  db: Database,
  discordUserId: string,
  emailHash: string,
  now: Date,
): Promise<LinkResult> {
  const [owner] = await db
    .select({ discordUserId: registryLinks.discordUserId })
    .from(registryLinks)
    .where(eq(registryLinks.emailHash, emailHash));
  if (owner && owner.discordUserId !== discordUserId) {
    return { status: "duplicate", linkedTo: owner.discordUserId };
  }
  await db
    .insert(registryLinks)
    .values({ discordUserId, emailHash, linkedAt: now })
    .onConflictDoUpdate({ target: registryLinks.discordUserId, set: { emailHash, linkedAt: now } });
  return { status: "linked" };
}
