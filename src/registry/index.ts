import { fileURLToPath } from "node:url";
import { Events } from "discord.js";

import { registerGuildCommand } from "../core/commands.ts";
import type { BotContext, BotModule, ModuleSetup } from "../core/module.ts";

import { CODE_BUTTON_PREFIX, HELP_BUTTON_PREFIX, START_BUTTON_PREFIX } from "./interactions.ts";
import { paidMembersSetup } from "./paid_members.ts";
import {
  CODE_FORM_PREFIX,
  EMAIL_FORM_PREFIX,
  handleCodeForm,
  handleEmailForm,
  handleEnterCodeButton,
  handleHelpButton,
  handleRegisterCommand,
  handleStartButton,
  REGISTER_COMMAND_NAME,
  type RegisterContext,
  registerCommand,
} from "./register_handlers.ts";
import {
  handleRegistryCommand,
  REGISTRY_COMMAND_NAME,
  registryCommand,
  type UnlinkContext,
} from "./unlink.ts";

// How to reach SASE, sent to someone who isn't on the paid list. Officers keep it up to date.
const CONTACT_PATH = fileURLToPath(new URL("./sase-contact.txt", import.meta.url));
const CONTACT_PLACEHOLDER = "[officers:";

async function registerSetup({ client, config, db, logger }: BotContext): Promise<ModuleSetup> {
  const { paidMembers, email, registry } = config;
  if (!paidMembers || !email || !registry) {
    logger.warn(
      "/register is off: it needs PAID_MEMBER_ROLE_ID, BREVO_API_KEY, EMAIL_SENDER_ADDRESS " +
        "and the paid-member settings",
    );
    return {};
  }
  const contact = (await Bun.file(CONTACT_PATH).text()).trim();
  if (contact.includes(CONTACT_PLACEHOLDER)) {
    logger.warn(
      "src/registry/sase-contact.txt still has placeholder text, which people not on the paid " +
        "list are emailed. Fill it in before going live.",
    );
  }
  const context: RegisterContext = {
    db,
    logger,
    settings: { hashKey: paidMembers.hashKey, schoolYear: paidMembers.schoolYear, email, contact },
    paidMemberRoleId: registry.paidMemberRoleId,
    actionLogChannelId: config.channels.actionLog,
  };

  client.on(Events.InteractionCreate, (interaction) => {
    // The handlers catch and log their own errors.
    if (interaction.isChatInputCommand() && interaction.commandName === REGISTER_COMMAND_NAME) {
      void handleRegisterCommand(interaction, context);
    } else if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith(EMAIL_FORM_PREFIX)) {
        void handleEmailForm(interaction, context);
      } else if (interaction.customId.startsWith(CODE_FORM_PREFIX)) {
        void handleCodeForm(interaction, context);
      }
    }
  });
  registerGuildCommand(client, logger, registerCommand);

  return {
    buttons: {
      [START_BUTTON_PREFIX]: (interaction) => handleStartButton(interaction, context),
      [CODE_BUTTON_PREFIX]: (interaction) => handleEnterCodeButton(interaction, context),
      [HELP_BUTTON_PREFIX]: (interaction) => handleHelpButton(interaction, context),
    },
  };
}

// Officers' /registry unlink needs only the paid-member role, not the email or sheet settings.
function unlinkSetup({ client, config, db, logger }: BotContext): void {
  if (!config.registry) {
    return;
  }
  const context: UnlinkContext = {
    db,
    logger,
    paidMemberRoleId: config.registry.paidMemberRoleId,
    actionLogChannelId: config.channels.actionLog,
    officerRoleId: config.roles.officers,
  };
  client.on(Events.InteractionCreate, (interaction) => {
    // The handler catches and logs its own errors.
    if (interaction.isChatInputCommand() && interaction.commandName === REGISTRY_COMMAND_NAME) {
      void handleRegistryCommand(interaction, context);
    }
  });
  registerGuildCommand(client, logger, registryCommand);
}

export const registryModule: BotModule = {
  name: "registry",
  async register(context) {
    context.logger.info("Registry module registered");
    const sync = await paidMembersSetup(context);
    unlinkSetup(context);
    return { ...sync, ...(await registerSetup(context)) };
  },
};
