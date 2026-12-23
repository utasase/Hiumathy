// Thin Discord handlers for /register (#19); the steps are in register.ts. Every customId ends
// with the Discord user it was made for, so buttons and forms work after a restart.

import {
  ActionRowBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  InteractionContextType,
  MessageFlags,
  ModalBuilder,
  type ModalSubmitInteraction,
  type RepliableInteraction,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";

import { postAction, recordAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";
import { memberRoleIds } from "../core/permissions.ts";
import { chicagoDate } from "../core/scheduler.ts";

import { answer, type Handler, notifyOfficers, safely } from "./interactions.ts";
import {
  type DescribedOutcome,
  describeOutcome,
  finishRegistration,
  type HelpResult,
  membershipOf,
  type RegisterSettings,
  type Reply,
  recordRoleNotGiven,
  requestHelp,
  startRegistration,
} from "./register.ts";

export const REGISTER_COMMAND_NAME = "register";
// Forms are not routed by core; the module matches these itself.
export const EMAIL_FORM_PREFIX = "registry:email-form:";
export const CODE_FORM_PREFIX = "registry:code-form:";

const WHO_SHOULD_REGISTER =
  "SASE paid members: register to get the paid-member role and count for houses and points.";

export const registerCommand = new SlashCommandBuilder()
  .setName(REGISTER_COMMAND_NAME)
  .setDescription(WHO_SHOULD_REGISTER)
  .setContexts(InteractionContextType.Guild);

export interface RegisterContext {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: RegisterSettings;
  readonly paidMemberRoleId: string;
  readonly actionLogChannelId: string;
}

const NOT_YOURS: Reply = { content: "This button isn't for you. Run /register to start your own." };

// Buttons and forms work only for the member they were made for.
function forOwner<I extends ButtonInteraction | ModalSubmitInteraction>(
  handler: Handler<I, RegisterContext>,
): Handler<I, RegisterContext> {
  return safely(async (interaction, context) => {
    if (interaction.customId.split(":").at(-1) !== interaction.user.id) {
      await answer(interaction, NOT_YOURS);
      return;
    }
    await handler(interaction, context);
  });
}

// Gives the paid-member role and sets the nickname. Whether the role was given; a failure is
// logged.
async function giveRole(
  interaction: RepliableInteraction,
  context: RegisterContext,
  firstName: string | null,
): Promise<boolean> {
  try {
    const member = await interaction.guild?.members.fetch(interaction.user.id);
    if (!member) {
      throw new Error("not in the server");
    }
    await member.roles.add(context.paidMemberRoleId);
    if (firstName) {
      // Fails for members above the bot's role, such as the server owner; the role matters more.
      await member.setNickname(firstName).catch((err: unknown) => {
        context.logger.warn("Couldn't set a registered member's nickname", {
          error: errorType(err),
        });
      });
    }
    return true;
  } catch (err) {
    context.logger.error("Couldn't give the paid-member role", { error: errorType(err) });
    return false;
  }
}

// The role and the day's last step, for a linked member whose role Discord refused.
async function roleNotGiven(interaction: RepliableInteraction, context: RegisterContext) {
  const outcome = await recordRoleNotGiven(context.db, interaction.user.id, new Date());
  return describeOutcome(outcome, interaction.user.id);
}

const NOT_ACTIVE = "Your SASE membership isn't active this school year";

// A lapsed member keeps the link, so they can verify again, but not the role.
async function lapsedReply(
  interaction: ChatInputCommandInteraction,
  context: RegisterContext,
): Promise<Reply> {
  if (!memberRoleIds(interaction.member).includes(context.paidMemberRoleId)) {
    return {
      content: `${NOT_ACTIVE}, so you don't have the paid-member role. Register again once you've paid.`,
      buttons: ["start", "help"],
    };
  }
  try {
    const member = await interaction.guild?.members.fetch(interaction.user.id);
    if (!member) {
      throw new Error("not in the server");
    }
    await member.roles.remove(context.paidMemberRoleId);
  } catch (err) {
    context.logger.error("Couldn't remove a lapsed member's paid-member role", {
      error: errorType(err),
    });
    return {
      content: `${NOT_ACTIVE}, but I couldn't remove the paid-member role. Press Get help.`,
      buttons: ["help"],
    };
  }
  await recordAction(context.db, {
    actorId: interaction.user.id,
    action: "registry.lapsed_role_removed",
    targetId: interaction.user.id,
  });
  return {
    content: `${NOT_ACTIVE}, so I removed the paid-member role. Register again once you've paid.`,
    buttons: ["start", "help"],
  };
}

export const handleRegisterCommand: Handler<ChatInputCommandInteraction, RegisterContext> = safely(
  async (interaction, context) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const membership = await membershipOf(context.db, interaction.user.id, new Date());
    const hasRole = memberRoleIds(interaction.member).includes(context.paidMemberRoleId);
    // With no link but the role, e.g. the cleanup deleted a long-lapsed member's link.
    if (membership.status === "lapsed" || (membership.status === "not_linked" && hasRole)) {
      await answer(interaction, await lapsedReply(interaction, context));
      return;
    }
    if (membership.status === "not_linked") {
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
    if (hasRole) {
      await answer(interaction, { content: status });
    } else if (await giveRole(interaction, context, null)) {
      await answer(interaction, { content: `${status} I gave you the paid-member role again.` });
    } else {
      await answer(interaction, (await roleNotGiven(interaction, context)).reply);
    }
  },
);

function form(customId: string, title: string, input: TextInputBuilder): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}

export const handleStartButton: Handler<ButtonInteraction, RegisterContext> = forOwner(
  async (interaction) => {
    const input = new TextInputBuilder()
      .setCustomId("email")
      .setLabel("Email you paid SASE dues with")
      .setStyle(TextInputStyle.Short)
      .setRequired(true);
    await interaction.showModal(
      form(`${EMAIL_FORM_PREFIX}${interaction.user.id}`, "Register as a SASE paid member", input),
    );
  },
);

export const handleEnterCodeButton: Handler<ButtonInteraction, RegisterContext> = forOwner(
  async (interaction) => {
    const input = new TextInputBuilder()
      .setCustomId("code")
      .setLabel("6-digit code from your email")
      .setStyle(TextInputStyle.Short)
      .setMinLength(6)
      .setMaxLength(6)
      .setRequired(true);
    await interaction.showModal(
      form(`${CODE_FORM_PREFIX}${interaction.user.id}`, "Enter your code", input),
    );
  },
);

// Tells officers when the outcome calls for it, then answers the member.
async function respond(
  interaction: ModalSubmitInteraction,
  context: RegisterContext,
  described: DescribedOutcome,
): Promise<void> {
  if (described.log) {
    context.logger.error(described.log);
  }
  if (described.notice) {
    await notifyOfficers(interaction, context, described.notice);
  }
  await answer(interaction, described.reply);
}

export const handleEmailForm: Handler<ModalSubmitInteraction, RegisterContext> = forOwner(
  async (interaction, context) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const outcome = await startRegistration(
      context.db,
      context.settings,
      interaction.user.id,
      interaction.fields.getTextInputValue("email"),
      new Date(),
    );
    await respond(interaction, context, describeOutcome(outcome, interaction.user.id));
  },
);

export const handleCodeForm: Handler<ModalSubmitInteraction, RegisterContext> = forOwner(
  async (interaction, context) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const outcome = await finishRegistration(
      context.db,
      context.settings,
      interaction.user.id,
      interaction.fields.getTextInputValue("code"),
      new Date(),
    );
    // The link is saved either way; without the role the member is sent to Get help.
    const roleMissing =
      outcome.kind === "linked" && !(await giveRole(interaction, context, outcome.firstName));
    await respond(
      interaction,
      context,
      roleMissing
        ? await roleNotGiven(interaction, context)
        : describeOutcome(outcome, interaction.user.id),
    );
  },
);

export const handleHelpButton: Handler<ButtonInteraction, RegisterContext> = forOwner(
  async (interaction, context) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let result: HelpResult;
    try {
      result = await requestHelp(
        context.db,
        context.logger,
        interaction.user.id,
        new Date(),
        (content) => postAction(interaction.client, context.actionLogChannelId, { content }),
      );
    } catch (err) {
      context.logger.error("Couldn't post a /register help request", { error: errorType(err) });
      await answer(interaction, {
        content: "Your request didn't go through. Try again in a few minutes.",
      });
      return;
    }
    await answer(interaction, {
      content:
        result === "sent"
          ? "An officer has been told and will reach out to you."
          : "You already asked for help today. An officer will reach out to you.",
    });
  },
);
