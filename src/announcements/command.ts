import {
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  InteractionContextType,
} from "discord.js";

export const SUBMIT_DRAFT_COMMAND_NAME = "Submit as Announcement Draft";

export const submitDraftCommand = new ContextMenuCommandBuilder()
  .setName(SUBMIT_DRAFT_COMMAND_NAME)
  .setType(ApplicationCommandType.Message)
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(0);
