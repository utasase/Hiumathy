import { type Client, InteractionContextType, SlashCommandBuilder } from "discord.js";

export const HIUMATHY_COMMAND_NAME = "hiumathy";

export const hiumathyCommand = new SlashCommandBuilder()
  .setName(HIUMATHY_COMMAND_NAME)
  .setDescription("Turn Hiumathy's AI replies on or off")
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(0)
  .addSubcommand((sub) =>
    sub
      .setName("on")
      .setDescription("Turn AI replies on in this channel")
      .addBooleanOption((option) =>
        option.setName("all").setDescription("Lift the server-wide off instead"),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("off")
      .setDescription("Turn AI replies off in this channel")
      .addBooleanOption((option) =>
        option.setName("all").setDescription("Turn AI replies off everywhere instead"),
      ),
  );

export async function registerAiCommands(client: Client<true>, guildId: string): Promise<void> {
  await client.application.commands.create(hiumathyCommand.toJSON(), guildId);
}
