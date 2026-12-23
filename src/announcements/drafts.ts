// The approval flow's shared helpers: reading custom IDs, checking officers, and preparing a
// draft's text.

import {
  type ActionRowBuilder,
  type ButtonBuilder,
  type ButtonInteraction,
  type ChannelSelectMenuBuilder,
  type ChannelSelectMenuInteraction,
  type MessageContextMenuCommandInteraction,
  MessageFlags,
  type Role,
} from "discord.js";
import { and, desc, eq } from "drizzle-orm";

import { ANNOUNCEMENT_APPROVE_ACTION } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import { isOfficer, memberRoleIds } from "../core/permissions.ts";
import { actionLog, draftedAnnouncements } from "../core/schema.ts";

// #region Constants

const DISCORD_ID_PATTERN = /^\d{17,20}$/;

// Block pings to broad or privileged roles.
const BLOCKED_ROLE_TAGS = new Set(["@everyone", "admin", "officers"]);

export const MESSAGES = {
  invalidInteraction: "This announcement action is invalid or has expired.",
  notOfficer: "You do not have permission to approve announcements.",
  ownDraft: "You can't approve a draft you wrote.",
  invalidChannel: "Select a valid announcement channel.",
} as const;

// #endregion

// #region Types

type OfficerInteraction = ButtonInteraction | ChannelSelectMenuInteraction;

type IdTuples = { 1: [string]; 2: [string, string]; 3: [string, string, string] };

// #endregion

// #region Helpers

export const byDraft = (draftId: string) => eq(draftedAnnouncements.draftMessageId, draftId);

export function isDiscordId(value: string | undefined): value is string {
  return value !== undefined && DISCORD_ID_PATTERN.test(value);
}

function parseIds<N extends keyof IdTuples>(
  customId: string,
  prefix: string,
  count: N,
): IdTuples[N] | undefined {
  const parts = customId.slice(prefix.length).split(":");
  if (parts.length !== count || !parts.every(isDiscordId)) return undefined;
  return parts as IdTuples[N];
}

export function replyEphemeral(
  interaction: OfficerInteraction | MessageContextMenuCommandInteraction,
  options: {
    content: string;
    components?: ActionRowBuilder<ButtonBuilder | ChannelSelectMenuBuilder>[];
  },
): Promise<unknown> {
  return interaction.reply({ ...options, flags: MessageFlags.Ephemeral });
}

export async function authorizeOfficer<N extends keyof IdTuples>(
  interaction: OfficerInteraction,
  prefix: string,
  officerRoleId: string,
  idCount: N,
): Promise<IdTuples[N] | undefined> {
  const ids = parseIds(interaction.customId, prefix, idCount);

  if (!interaction.guildId || !ids) {
    await replyEphemeral(interaction, { content: MESSAGES.invalidInteraction });
    return undefined;
  }

  if (!isOfficer(memberRoleIds(interaction.member), officerRoleId)) {
    await replyEphemeral(interaction, { content: MESSAGES.notOfficer });
    return undefined;
  }

  return ids;
}

export async function lastApproverId(
  db: Database,
  draftRowId: number,
): Promise<string | undefined> {
  const [entry] = await db
    .select({ actorId: actionLog.actorId })
    .from(actionLog)
    .where(
      and(
        eq(actionLog.action, ANNOUNCEMENT_APPROVE_ACTION),
        eq(actionLog.targetId, String(draftRowId)),
      ),
    )
    .orderBy(desc(actionLog.id))
    .limit(1);
  return entry?.actorId;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function prepareAnnouncement(
  text: string,
  bot: { readonly id: string; readonly username: string },
  guildRoles: Iterable<Pick<Role, "id" | "name">>,
): { content: string; roles: string[] } {
  // Match longer role names before shorter overlapping names.
  const allRoles = [...guildRoles].sort((a, b) => b.name.length - a.name.length);
  const botName = bot.username.toLowerCase();

  // Remove every mention form of the bot before resolving role pings.
  const botForms = [
    `<@!?${bot.id}>`,
    ...allRoles.filter((r) => r.name.toLowerCase() === botName).map((r) => `<@&${r.id}>`),
    `@${escapeRegExp(bot.username)}(?![\\w-])`,
  ];
  let content = text.replace(new RegExp(`(?:${botForms.join("|")})[ \\t]*`, "gi"), "");

  const roles = new Set<string>();
  for (const { id, name } of allRoles) {
    if (BLOCKED_ROLE_TAGS.has(name.toLowerCase())) continue;
    content = content.replace(new RegExp(`@-${escapeRegExp(name)}(?![\\w-])`, "gi"), () => {
      roles.add(id);
      return `<@&${id}>`;
    });
  }

  return { content: content.trim(), roles: [...roles] };
}

// #endregion

// #endregion
