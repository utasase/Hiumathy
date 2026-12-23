import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { eq, inArray } from "drizzle-orm";

import { postAction, recordAction } from "../core/action_logger.ts";
import type { Database, Transaction } from "../core/db.ts";
import type { Logger } from "../core/logger.ts";
import { isOfficer, memberRoleIds } from "../core/permissions.ts";
import { aiOff } from "../core/schema.ts";

import { HIUMATHY_COMMAND_NAME } from "./command.ts";
import { answerChannelId, type IsChannelOn } from "./gate.ts";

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

interface SwitchResult {
  readonly changed: boolean;
  readonly offEverywhere: boolean;
}

// "on all" lifts only the server-wide off; channels turned off one by one stay off. A switch
// that changes no row is not an officer action, so it is not logged.
async function setSwitch(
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

interface Confirmation extends SwitchResult {
  readonly on: boolean;
  readonly everywhere: boolean;
  readonly channelId: string;
}

function confirmation({ on, everywhere, changed, offEverywhere, channelId }: Confirmation): string {
  const state = on ? "on" : "off";
  const now = changed ? "now" : "already";
  if (everywhere) {
    if (!changed) return `Hiumathy is already ${state} everywhere.`;
    return on
      ? "Hiumathy is back on everywhere, except channels turned off one by one."
      : "Hiumathy is now off everywhere.";
  }
  if (on && offEverywhere) {
    return (
      `Hiumathy is ${now} on in <#${channelId}>, but it is still off everywhere. ` +
      "Use `/hiumathy on all: True` to turn it back on."
    );
  }
  return `Hiumathy is ${now} ${state} in <#${channelId}>.`;
}

export function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export interface HiumathyCommandContext {
  readonly officerRoleId: string;
  readonly actionLogChannelId: string;
  readonly db: Database;
  readonly logger: Logger;
}

export async function handleHiumathyCommand(
  interaction: ChatInputCommandInteraction,
  { officerRoleId, actionLogChannelId, db, logger }: HiumathyCommandContext,
): Promise<void> {
  if (interaction.commandName !== HIUMATHY_COMMAND_NAME) return;

  // Defer first: Discord drops the reply if a slow database holds it past three seconds.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (!isOfficer(memberRoleIds(interaction.member), officerRoleId)) {
    await interaction.editReply({ content: "Only officers can turn Hiumathy on or off." });
    return;
  }

  const { channel } = interaction;
  if (!channel) {
    await interaction.editReply({ content: "Use this command in a server channel." });
    return;
  }

  const on = interaction.options.getSubcommand() === "on";
  const everywhere = interaction.options.getBoolean("all") === true;
  const channelId = answerChannelId(channel);

  let result: SwitchResult;
  try {
    result = await setSwitch(db, interaction.user.id, everywhere ? EVERYWHERE : channelId, on);
  } catch (error) {
    // Only the type: a database error message can carry connection details.
    logger.error("Failed to save the AI switch", { error: errorType(error) });
    await interaction.editReply({
      content: "Couldn't save that change, so nothing was changed. Try again.",
    });
    return;
  }

  const content = confirmation({ ...result, on, everywhere, channelId });
  if (!result.changed) {
    await interaction.editReply({ content });
    return;
  }

  const where = everywhere ? "everywhere" : `in <#${channelId}>`;
  const followUps = await Promise.allSettled([
    interaction.editReply({ content }),
    postAction(interaction.client, actionLogChannelId, {
      content: `<@${interaction.user.id}> turned Hiumathy ${on ? "on" : "off"} ${where}.`,
    }),
  ]);
  for (const followUp of followUps) {
    if (followUp.status === "rejected") {
      logger.error("Switched the AI, but a follow-up step failed", {
        error: errorType(followUp.reason),
      });
    }
  }
}
