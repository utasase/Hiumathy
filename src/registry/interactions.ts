// What the registry's Discord handlers share: private replies with buttons, error handling,
// officer notices and member lookups. Every button customId ends with the Discord user it was
// made for, so buttons work after a restart.

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  DiscordAPIError,
  type GuildMember,
  MessageFlags,
  RESTJSONErrorCodes,
  type RepliableInteraction,
} from "discord.js";

import { postAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";

import type { Reply, ReplyButton } from "./register.ts";

export const START_BUTTON_PREFIX = "registry:start:";
export const CODE_BUTTON_PREFIX = "registry:code:";
export const HELP_BUTTON_PREFIX = "registry:help:";

// What every registry command needs.
export interface RegistryContext {
  readonly db: Database;
  readonly logger: Logger;
  readonly paidMemberRoleId: string;
  readonly actionLogChannelId: string;
}

export type Handler<I, C> = (interaction: I, context: C) => Promise<void>;

const BUTTONS: Record<ReplyButton, { prefix: string; label: string; style: ButtonStyle }> = {
  start: { prefix: START_BUTTON_PREFIX, label: "Register", style: ButtonStyle.Primary },
  code: { prefix: CODE_BUTTON_PREFIX, label: "Enter code", style: ButtonStyle.Primary },
  help: { prefix: HELP_BUTTON_PREFIX, label: "Get help", style: ButtonStyle.Secondary },
};

const SOMETHING_WENT_WRONG: Reply = {
  content: "Something went wrong. Try again, or press Get help.",
  buttons: ["help"],
};

function payload(userId: string, reply: Reply) {
  const buttons = (reply.buttons ?? []).map((name) =>
    new ButtonBuilder()
      .setCustomId(`${BUTTONS[name].prefix}${userId}`)
      .setLabel(BUTTONS[name].label)
      .setStyle(BUTTONS[name].style),
  );
  return {
    content: reply.content,
    components:
      buttons.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [],
  };
}

export async function answer(interaction: RepliableInteraction, reply: Reply): Promise<void> {
  const message = payload(interaction.user.id, reply);
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(message);
  } else {
    await interaction.reply({ ...message, flags: MessageFlags.Ephemeral });
  }
}

// A handler that throws still answers, so the member is never left with "thinking…". Only the
// error's type is logged: the error can hold what the member typed.
export function safely<I extends RepliableInteraction, C extends { readonly logger: Logger }>(
  handler: Handler<I, C>,
  fallback: Reply = SOMETHING_WENT_WRONG,
): Handler<I, C> {
  return async (interaction, context) => {
    try {
      await handler(interaction, context);
    } catch (err) {
      context.logger.error("Failed to handle a registry interaction", { error: errorType(err) });
      await answer(interaction, fallback).catch(() => {});
    }
  };
}

// A failed post is only logged: what it reports has already happened.
export async function notifyOfficers(
  interaction: RepliableInteraction,
  context: RegistryContext,
  content: string,
): Promise<void> {
  try {
    await postAction(interaction.client, context.actionLogChannelId, { content });
  } catch (err) {
    context.logger.error("Couldn't post a registry notice to the action log", {
      error: errorType(err),
    });
  }
}

// Undefined only when the user isn't in the server; any other failure, such as a rate limit, is
// thrown.
export async function fetchMember(
  interaction: RepliableInteraction,
  userId: string,
): Promise<GuildMember | undefined> {
  try {
    return await interaction.guild?.members.fetch(userId);
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownMember) {
      return undefined;
    }
    throw err;
  }
}
