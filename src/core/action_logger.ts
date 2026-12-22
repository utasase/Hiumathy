import type { Client, MessageCreateOptions } from "discord.js";

import type { Database } from "./db.ts";
import { actionLog } from "./schema.ts";

export interface OfficerAction {
  readonly actorId: string;
  // What was done, as `<feature>.<verb>`, e.g. `announcement.approve`.
  readonly action: string;
  readonly targetId: string;
}

// Saves the action first so it is recorded even if the log channel post fails.
export async function logAction(
  db: Database,
  client: Client,
  actionLogChannelId: string,
  action: OfficerAction,
  message: MessageCreateOptions,
): Promise<void> {
  await db.insert(actionLog).values(action);

  const channel = await client.channels.fetch(actionLogChannelId);
  if (!channel || channel.id !== actionLogChannelId || !channel.isSendable()) {
    throw new Error("Configured action-log channel is unavailable or not text-based");
  }

  await channel.send({ ...message, allowedMentions: { parse: [] } });
}
