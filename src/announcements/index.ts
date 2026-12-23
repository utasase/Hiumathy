import { Events } from "discord.js";
import { eq } from "drizzle-orm";

import type { BotModule } from "../core/module.ts";
import { draftedAnnouncements } from "../core/schema.ts";

import {
  APPROVAL_BUTTON_PREFIX,
  CANCEL_BUTTON_PREFIX,
  CHANNEL_SELECT_PREFIX,
  CONFIRM_BUTTON_PREFIX,
  handleAnnouncementChannelSelect,
  handleApprovalButton,
  handleCancelAnnouncement,
  handleConfirmAnnouncement,
  handleDraftEdited,
  handleSubmitDraftCommand,
  replyWithApprovalButton,
} from "./approval.ts";
import { registerAnnouncementCommands } from "./command.ts";

const MIN_DRAFT_LENGTH: number = 200;

export const announcementsModule: BotModule = {
  name: "announcements",
  register: async ({ client, config, logger, db }) => {
    await db
      .update(draftedAnnouncements)
      .set({ status: "pending" })
      .where(eq(draftedAnnouncements.status, "publishing"));

    const screeningChannelId = config.channels.announcementScreening;

    client.on(Events.MessageCreate, (message) => {
      if (message.author.bot) return;

      if (message.mentions.everyone) return;

      const isLong = message.content.length >= MIN_DRAFT_LENGTH;
      const hasRolePing = client.user && message.mentions.has(client.user);

      if (isLong || hasRolePing) {
        void replyWithApprovalButton(message, screeningChannelId, db).catch((error: unknown) => {
          logger.error("Failed to reply to announcement draft", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });

    client.on(Events.MessageUpdate, (_oldMessage, newMessage) => {
      if (newMessage.channelId !== screeningChannelId) return;

      void (async () => {
        const draft = newMessage.partial ? await newMessage.fetch() : newMessage;
        await handleDraftEdited(draft, screeningChannelId, db);
      })().catch((error: unknown) => {
        logger.error("Failed to handle draft edit", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });

    const officersRoleId = config.roles.officers;

    client.on(Events.InteractionCreate, (interaction) => {
      const onError = (label: string) => (error: unknown) => {
        logger.error(label, {
          error: error instanceof Error ? error.message : String(error),
        });
      };

      if (interaction.isMessageContextMenuCommand()) {
        void handleSubmitDraftCommand(interaction, officersRoleId, db).catch(
          onError("Failed to handle submit-draft command"),
        );
      }
    });

    client.once(Events.ClientReady, (readyClient) => {
      const guildId = readyClient.guilds.cache.first()?.id;
      if (!guildId) {
        logger.error("Failed to register announcement commands: bot is not in a guild");
        return;
      }

      registerAnnouncementCommands(readyClient, guildId).catch((error: unknown) => {
        logger.error("Failed to register announcement commands", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });

    logger.info("Announcements module registered");

    return {
      buttons: {
        [APPROVAL_BUTTON_PREFIX]: (interaction) =>
          handleApprovalButton(interaction, officersRoleId, db),
        [CONFIRM_BUTTON_PREFIX]: (interaction) =>
          handleConfirmAnnouncement(
            interaction,
            officersRoleId,
            db,
            logger,
            config.channels.actionLog,
          ),
        [CANCEL_BUTTON_PREFIX]: handleCancelAnnouncement,
      },
      menus: {
        [CHANNEL_SELECT_PREFIX]: async (interaction) => {
          // MenuHandler covers every select-menu type; this one is a channel menu.
          if (!interaction.isChannelSelectMenu()) {
            throw new Error("expected a channel menu");
          }
          await handleAnnouncementChannelSelect(interaction, officersRoleId, db);
        },
      },
    };
  },
};
