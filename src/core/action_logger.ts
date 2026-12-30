import type { Client, MessageCreateOptions } from "discord.js";

import type { Database, Transaction } from "./db.ts";
import { actionLog } from "./schema.ts";

// Shared by announcements, which writes it, and the data cleanup, which reads it.
export const ANNOUNCEMENT_APPROVE_ACTION = "announcement.approve";
export const ANNOUNCEMENT_CANCEL_ACTION = "announcement.cancel";

export interface ActionLogEntry {
  // Who acted: an officer, or the bot's own user ID for scheduled jobs.
  readonly actorId: string;
  // What was done, as `<feature>.<verb>`, e.g. `announcement.approve`.
  readonly action: string;
  readonly targetId: string;
}

// Pass the transaction that makes the change, so the change and its log entry commit together.
export async function recordAction(
  db: Database | Transaction,
  entry: ActionLogEntry,
): Promise<void> {
  await db.insert(actionLog).values(entry);
}

export async function postAction(
  client: Client,
  actionLogChannelId: string,
  message: MessageCreateOptions,
): Promise<void> {
  const channel = await client.channels.fetch(actionLogChannelId);
  if (!channel || channel.id !== actionLogChannelId || !channel.isSendable()) {
    throw new Error("Configured action-log channel is unavailable or not text-based");
  }

  await channel.send({ ...message, allowedMentions: { parse: [] } });
}

// For action-log summaries, e.g. `count(1, "row", "rows")` is `1 row`.
export function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
