import {
  ApplicationCommandType,
  type Client,
  ContextMenuCommandBuilder,
  InteractionContextType,
} from "discord.js";

export const SUBMIT_DRAFT_COMMAND_NAME = "Submit as Announcement Draft";

export const submitDraftCommand = new ContextMenuCommandBuilder()
  .setName(SUBMIT_DRAFT_COMMAND_NAME)
  .setType(ApplicationCommandType.Message)
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(0);

export async function registerAnnouncementCommands(
  client: Client<true>,
  guildId: string,
): Promise<void> {
  await client.application.commands.create(submitDraftCommand.toJSON(), guildId);
}
