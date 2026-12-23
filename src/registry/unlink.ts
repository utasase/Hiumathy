// `/registry unlink @member` (#19): officers remove a member's link and paid-member role, e.g.
// after the member lost their Discord account, so they can register again.

import {
  type ChatInputCommandInteraction,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";

import { recordAction } from "../core/action_logger.ts";
import { errorType } from "../core/logger.ts";
import { isOfficer, memberRoleIds } from "../core/permissions.ts";

import {
  fetchMember,
  type Handler,
  notifyOfficers,
  type RegistryContext,
  safely,
} from "./interactions.ts";
import { unlinkAccount } from "./links.ts";

export const REGISTRY_COMMAND_NAME = "registry";

export const registryCommand = new SlashCommandBuilder()
  .setName(REGISTRY_COMMAND_NAME)
  .setDescription("Officer tools for the member registry")
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(0)
  .addSubcommand((sub) =>
    sub
      .setName("unlink")
      .setDescription("Remove a member's registration and paid-member role")
      .addUserOption((option) =>
        option.setName("member").setDescription("The member to unlink").setRequired(true),
      ),
  );

export interface UnlinkContext extends RegistryContext {
  readonly officerRoleId: string;
}

// A member who left the server has no role to remove.
async function removeRole(
  interaction: ChatInputCommandInteraction,
  context: UnlinkContext,
  memberId: string,
): Promise<"removed" | "not_held" | "failed"> {
  try {
    const member = await fetchMember(interaction, memberId);
    if (!member?.roles.cache.has(context.paidMemberRoleId)) {
      return "not_held";
    }
    await member.roles.remove(context.paidMemberRoleId);
    return "removed";
  } catch (err) {
    context.logger.warn("Couldn't remove the paid-member role on unlink", {
      error: errorType(err),
    });
    return "failed";
  }
}

export const handleRegistryCommand: Handler<ChatInputCommandInteraction, UnlinkContext> = safely(
  async (interaction, context) => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    // Default permissions only hide the command; this is the real check.
    if (!isOfficer(memberRoleIds(interaction.member), context.officerRoleId)) {
      await interaction.editReply({ content: "Only officers can unlink members." });
      return;
    }
    const officerId = interaction.user.id;
    const memberId = interaction.options.getUser("member", true).id;
    if (await unlinkAccount(context.db, officerId, memberId)) {
      const role = await removeRole(interaction, context, memberId);
      await notifyOfficers(
        interaction,
        context,
        `<@${officerId}> unlinked <@${memberId}> from the registry.`,
      );
      await interaction.editReply({
        content:
          role === "failed"
            ? `Unlinked <@${memberId}>, but I couldn't remove the paid-member role; remove it by hand.`
            : `Unlinked <@${memberId}>. They can run /register again.`,
      });
      return;
    }
    // E.g. the link was deleted by the cleanup after the membership lapsed.
    const role = await removeRole(interaction, context, memberId);
    if (role === "removed") {
      await recordAction(context.db, {
        actorId: officerId,
        action: "registry.role_removed",
        targetId: memberId,
      });
      await notifyOfficers(
        interaction,
        context,
        `<@${officerId}> removed the paid-member role from <@${memberId}>, who wasn't registered.`,
      );
      await interaction.editReply({
        content: `<@${memberId}> wasn't registered, but had the paid-member role. I removed it.`,
      });
      return;
    }
    await interaction.editReply({
      content:
        role === "failed"
          ? `<@${memberId}> isn't registered, but I couldn't check or remove the paid-member role; remove it by hand if they have it.`
          : `<@${memberId}> isn't registered.`,
    });
  },
  { content: "Something went wrong. Try again." },
);
