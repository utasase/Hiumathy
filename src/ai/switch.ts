import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { eq, inArray } from "drizzle-orm";

import { postAction, recordAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import type { Logger } from "../core/logger.ts";
import { isOfficer } from "../core/permissions.ts";
import { aiOff } from "../core/schema.ts";

import { HIUMATHY_COMMAND_NAME } from "./command.ts";
import type { IsChannelOn } from "./gate.ts";

// The `ai_off` scope that turns the AI off in every channel.
const EVERYWHERE = "all";

const MESSAGES = {
  notOfficer: "Only officers can turn Hiumathy on or off.",
  noChannel: "Use this command in a server channel.",
} as const;

// The AI is on in a channel unless officers turned off that channel or the whole server.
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

async function isOffEverywhere(db: Database): Promise<boolean> {
  const rows = await db.select().from(aiOff).where(eq(aiOff.scope, EVERYWHERE));
  return rows.length > 0;
}

// "on all" lifts only the server-wide off; channels turned off one by one stay off.
async function setSwitch(db: Database, actorId: string, scope: string, on: boolean) {
  await db.transaction(async (tx) => {
    if (on) {
      await tx.delete(aiOff).where(eq(aiOff.scope, scope));
    } else {
      await tx.insert(aiOff).values({ scope }).onConflictDoNothing();
    }
    await recordAction(tx, { actorId, action: on ? "ai.on" : "ai.off", targetId: scope });
  });
}

function actorRoleIds({ member }: ChatInputCommandInteraction): string[] {
  if (!member) return [];
  const { roles } = member;
  return Array.isArray(roles) ? roles : [...roles.cache.keys()];
}

// Return false only when another handler should process the interaction.
export async function handleHiumathyCommand(
  interaction: ChatInputCommandInteraction,
  officerRoleId: string,
  db: Database,
  logger: Logger,
  actionLogChannelId: string,
): Promise<boolean> {
  if (interaction.commandName !== HIUMATHY_COMMAND_NAME) return false;

  const reply = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

  if (!interaction.guildId || !isOfficer(actorRoleIds(interaction), officerRoleId)) {
    await reply(MESSAGES.notOfficer);
    return true;
  }

  const { channel } = interaction;
  if (!channel) {
    await reply(MESSAGES.noChannel);
    return true;
  }

  const on = interaction.options.getSubcommand() === "on";
  const everywhere = interaction.options.getBoolean("all") === true;
  // A thread follows its parent channel, as the gate does.
  const channelId = channel.isThread() && channel.parentId ? channel.parentId : channel.id;
  const scope = everywhere ? EVERYWHERE : channelId;
  const state = on ? "on" : "off";

  await setSwitch(db, interaction.user.id, scope, on);

  if (everywhere) {
    await reply(
      on
        ? "Hiumathy is back on everywhere, except channels turned off one by one."
        : "Hiumathy is now off everywhere.",
    );
  } else if (on && (await isOffEverywhere(db))) {
    await reply(
      `Hiumathy is now on in <#${channelId}>, but it is still off everywhere. ` +
        "Use `/hiumathy on all: True` to turn it back on.",
    );
  } else {
    await reply(`Hiumathy is now ${state} in <#${channelId}>.`);
  }

  const where = everywhere ? "everywhere" : `in <#${channelId}>`;
  try {
    await postAction(interaction.client, actionLogChannelId, {
      content: `<@${interaction.user.id}> turned Hiumathy ${state} ${where}.`,
    });
  } catch (error) {
    logger.error("Switched the AI, but posting to the action log failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return true;
}
