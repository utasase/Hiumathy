import { eq, inArray } from "drizzle-orm";

import { recordAction } from "../core/action_logger.ts";
import type { Database, Transaction } from "../core/db.ts";
import { aiOff } from "../core/schema.ts";

import type { IsChannelOn } from "./gate.ts";

const EVERYWHERE = "all";

export function isChannelOnInDatabase(db: Database): IsChannelOn {
  return async (channelId) => {
    const rows = await db
      .select({ scope: aiOff.scope })
      .from(aiOff)
      .where(inArray(aiOff.scope, [channelId, EVERYWHERE]))
      .limit(1);
    return rows.length === 0;
  };
}

async function isOffEverywhere(db: Database | Transaction): Promise<boolean> {
  const rows = await db
    .select({ scope: aiOff.scope })
    .from(aiOff)
    .where(eq(aiOff.scope, EVERYWHERE));
  return rows.length > 0;
}

export interface SwitchResult {
  readonly changed: boolean;
  readonly offEverywhere: boolean;
}

// "on all" lifts only the server-wide off; channels turned off one by one stay off. A switch
// that changes no row is not an officer action, so it is not logged.
export async function setSwitch(
  db: Database,
  actorId: string,
  scope: string,
  on: boolean,
): Promise<SwitchResult> {
  return db.transaction(async (tx) => {
    const changedRows = on
      ? await tx.delete(aiOff).where(eq(aiOff.scope, scope)).returning({ scope: aiOff.scope })
      : await tx
          .insert(aiOff)
          .values({ scope })
          .onConflictDoNothing()
          .returning({ scope: aiOff.scope });
    const changed = changedRows.length > 0;
    if (changed) {
      await recordAction(tx, { actorId, action: on ? "ai.on" : "ai.off", targetId: scope });
    }
    return { changed, offEverywhere: await isOffEverywhere(tx) };
  });
}
