// Links between Discord accounts and paid members (#19), one account per member. The member is
// known only by their email's keyed hash.

import { SQL } from "bun";
import { eq } from "drizzle-orm";

import { recordAction } from "../core/action_logger.ts";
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

async function ownerOf(db: Database, emailHash: string): Promise<string | undefined> {
  const [owner] = await db
    .select({ discordUserId: registryLinks.discordUserId })
    .from(registryLinks)
    .where(eq(registryLinks.emailHash, emailHash));
  return owner?.discordUserId;
}

// The insert's error when another account linked the same email after the check.
function isEmailTaken(err: unknown): boolean {
  const cause = err instanceof Error ? err.cause : undefined;
  return (
    cause instanceof SQL.PostgresError &&
    cause.errno === "23505" &&
    cause.constraint === "registry_links_email_hash_unique"
  );
}

// Links the account, replacing any earlier link it had, e.g. a lapsed member's old email.
export async function linkAccount(
  db: Database,
  discordUserId: string,
  emailHash: string,
  now: Date,
): Promise<LinkResult> {
  const owner = await ownerOf(db, emailHash);
  if (owner && owner !== discordUserId) {
    return { status: "duplicate", linkedTo: owner };
  }
  try {
    await db
      .insert(registryLinks)
      .values({ discordUserId, emailHash, linkedAt: now })
      .onConflictDoUpdate({
        target: registryLinks.discordUserId,
        set: { emailHash, linkedAt: now },
      });
  } catch (err) {
    const racedOwner = isEmailTaken(err) ? await ownerOf(db, emailHash) : undefined;
    if (!racedOwner) {
      throw err;
    }
    return { status: "duplicate", linkedTo: racedOwner };
  }
  return { status: "linked" };
}

// Whether there was a link to remove. A removal is logged as the officer's action.
export async function unlinkAccount(
  db: Database,
  officerId: string,
  discordUserId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(registryLinks)
      .where(eq(registryLinks.discordUserId, discordUserId))
      .returning({ discordUserId: registryLinks.discordUserId });
    if (removed.length === 0) {
      return false;
    }
    await recordAction(tx, {
      actorId: officerId,
      action: "registry.unlink",
      targetId: discordUserId,
    });
    return true;
  });
}
