import { Events } from "discord.js";
import { eq } from "drizzle-orm";

import { registerGuildCommand } from "../core/commands.ts";
import type { BotModule } from "../core/module.ts";
import { draftedAnnouncements } from "../core/schema.ts";

import {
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
import { APPROVAL_BUTTON_PREFIX } from "./builders.ts";
import { scheduledCommand, submitDraftCommand } from "./command.ts";
import {
  handleScheduleButton,
  handleScheduledCommand,
  handleScheduleSubmit,
  postScheduledAnnouncement,
  recoverStuckPosts,
  reportStuckPosts,
  SCHEDULE_BUTTON_PREFIX,
  SCHEDULE_MODAL_PREFIX,
  SCHEDULED_POST_JOB,
} from "./scheduled.ts";

const MIN_DRAFT_LENGTH: number = 200;

export const announcementsModule: BotModule = {
  name: "announcements",
  register: async ({ client, config, logger, db }) => {
    // Before the reset below, which would hide a scheduled post cut off while it was going out.
    const stuck = await recoverStuckPosts(db, new Date());
    if (stuck.length > 0) {
      client.once(Events.ClientReady, () => {
        void reportStuckPosts(client, stuck, config.channels.actionLog, logger);
      });
    }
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
    const scheduling = {
      bulletinChannelId: config.channels.bulletin,
      actionLogChannelId: config.channels.actionLog,
      db,
      logger,
    };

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
      } else if (
        interaction.isModalSubmit() &&
        interaction.customId.startsWith(SCHEDULE_MODAL_PREFIX)
      ) {
        void handleScheduleSubmit(interaction, {
          ...scheduling,
          officerRoleId: officersRoleId,
        }).catch(onError("Failed to handle the schedule form"));
      } else if (interaction.isChatInputCommand()) {
        void handleScheduledCommand(interaction, {
          officerRoleId: officersRoleId,
          actionLogChannelId: config.channels.actionLog,
          db,
          logger,
        }).catch(onError("Failed to handle /scheduled"));
      }
    });

    registerGuildCommand(client, logger, submitDraftCommand);
    registerGuildCommand(client, logger, scheduledCommand);

    logger.info("Announcements module registered");

    return {
      jobs: {
        [SCHEDULED_POST_JOB]: (job, signal) =>
          postScheduledAnnouncement(job.details, signal, { ...scheduling, client }),
      },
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
        [SCHEDULE_BUTTON_PREFIX]: (interaction) =>
          handleScheduleButton(interaction, officersRoleId),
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
