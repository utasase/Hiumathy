import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  InteractionContextType,
  SlashCommandBuilder,
} from "discord.js";

export const SUBMIT_DRAFT_COMMAND_NAME = "Submit as Announcement Draft";

export const submitDraftCommand = new ContextMenuCommandBuilder()
  .setName(SUBMIT_DRAFT_COMMAND_NAME)
  .setType(ApplicationCommandType.Message)
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(0);

export const SCHEDULED_COMMAND_NAME = "scheduled";

export const scheduledCommand = new SlashCommandBuilder()
  .setName(SCHEDULED_COMMAND_NAME)
  .setDescription("See or cancel announcements scheduled for the bulletin")
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(0)
  .addSubcommand((sub) =>
    sub.setName("list").setDescription("List scheduled posts with their Central times"),
  )
  .addSubcommand((sub) =>
    sub
      .setName("cancel")
      .setDescription("Cancel a scheduled post")
      .addIntegerOption((option) =>
        option.setName("id").setDescription("The post's ID from /scheduled list").setRequired(true),
      ),
  );
