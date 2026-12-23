import {
  ActionRowBuilder,
  type ButtonInteraction,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";

import { authorizeOfficer } from "./drafts.ts";

// #region Constants

export const SCHEDULE_BUTTON_PREFIX = "announcement:schedule:";
export const SCHEDULE_MODAL_PREFIX = "announcement:schedule-at:";

const WHEN_INPUT_ID = "when";
const TIME_EXAMPLE = "2027-01-15 18:00";

// One scheduled post per draft at a time, so a restart can never add it twice.
export const scheduledPostKey = (draftRowId: number): string => `announcement:${draftRowId}`;

// #endregion

// #region Handlers

export async function handleScheduleButton(
  interaction: ButtonInteraction,
  officerRoleId: string,
): Promise<void> {
  const ids = await authorizeOfficer(interaction, SCHEDULE_BUTTON_PREFIX, officerRoleId, 2);
  if (!ids) return;

  const [draftMessageId, botReplyId] = ids;
  const when = new TextInputBuilder()
    .setCustomId(WHEN_INPUT_ID)
    .setLabel("Date and time (Central time)")
    .setPlaceholder(TIME_EXAMPLE)
    .setStyle(TextInputStyle.Short)
    .setRequired(true);
  const modal = new ModalBuilder()
    .setCustomId(`${SCHEDULE_MODAL_PREFIX}${draftMessageId}:${botReplyId}`)
    .setTitle("Post at a set time")
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(when));

  await interaction.showModal(modal);
}

// #endregion
