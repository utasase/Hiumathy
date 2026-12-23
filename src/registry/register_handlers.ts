// Thin Discord handlers for /register (#19); the steps are in register.ts.

import {
  type ChatInputCommandInteraction,
  InteractionContextType,
  MessageFlags,
  type RepliableInteraction,
  SlashCommandBuilder,
} from "discord.js";

import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";
import { memberRoleIds } from "../core/permissions.ts";
import { chicagoDate } from "../core/scheduler.ts";

import { answer, type Handler, safely } from "./interactions.ts";
import { describeOutcome, membershipOf, recordRoleNotGiven } from "./register.ts";

export const REGISTER_COMMAND_NAME = "register";

const WHO_SHOULD_REGISTER =
  "SASE paid members: register to get the paid-member role and count for houses and points.";

export const registerCommand = new SlashCommandBuilder()
  .setName(REGISTER_COMMAND_NAME)
  .setDescription(WHO_SHOULD_REGISTER)
  .setContexts(InteractionContextType.Guild);

export interface RegisterContext {
  readonly db: Database;
  readonly logger: Logger;
  readonly paidMemberRoleId: string;
}

// Gives the paid-member role. Whether it was given; a failure is logged.
async function giveRole(
  interaction: RepliableInteraction,
  context: RegisterContext,
): Promise<boolean> {
  try {
    const member = await interaction.guild?.members.fetch(interaction.user.id);
    if (!member) {
      throw new Error("not in the server");
    }
    await member.roles.add(context.paidMemberRoleId);
    return true;
  } catch (err) {
    context.logger.error("Couldn't give the paid-member role", { error: errorType(err) });
    return false;
  }
}

// For a linked member whose role Discord refused.
async function roleNotGiven(interaction: RepliableInteraction, context: RegisterContext) {
  const outcome = await recordRoleNotGiven(context.db, interaction.user.id);
  return describeOutcome(outcome, interaction.user.id);
}

export const handleRegisterCommand: Handler<ChatInputCommandInteraction, RegisterContext> = safely(
  async (interaction, context) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const membership = await membershipOf(context.db, interaction.user.id, new Date());
    if (membership.status !== "active") {
      await answer(interaction, {
        content:
          `${WHO_SHOULD_REGISTER}\n\nYou aren't registered yet. Press Register and type the ` +
          "email you paid SASE dues with; you'll get an email from SASE.",
        buttons: ["start", "help"],
      });
      return;
    }
    const status = `You're registered as a SASE paid member (since ${chicagoDate(membership.linkedAt)}).`;
    // E.g. giving it failed before, or the member left the server and came back.
    if (memberRoleIds(interaction.member).includes(context.paidMemberRoleId)) {
      await answer(interaction, { content: status });
    } else if (await giveRole(interaction, context)) {
      await answer(interaction, { content: `${status} I gave you the paid-member role again.` });
    } else {
      await answer(interaction, (await roleNotGiven(interaction, context)).reply);
    }
  },
);
