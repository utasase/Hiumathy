export const ALL_MODULES = ["ai", "registry", "points", "announcements", "meetings"] as const;

export type ModuleName = (typeof ALL_MODULES)[number];

const MODULE_SET: ReadonlySet<string> = new Set(ALL_MODULES);
const SNOWFLAKE_PATTERN = /^\d{17,20}$/;
const HOUSE_NAME_PATTERN = /^[a-z0-9_-]+$/;

export interface BotConfig {
  readonly token: string;
  readonly databaseUrl: string;
  readonly llm: {
    readonly baseUrl: string;
    readonly model: string;
    readonly apiKey?: string;
  };
  readonly roles: {
    readonly officers: string;
    readonly members: string;
    readonly houses: Readonly<Record<string, string>>;
    readonly houseLeaders: Readonly<Record<string, string>>;
  };
  readonly channels: {
    readonly actionLog: string;
    readonly announcements: string;
    readonly announcementScreening: string;
    readonly bulletin: string;
    readonly forms: string;
  };
  readonly enabledModules: readonly ModuleName[];
}

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n- ${issues.join("\n- ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

function readRequired(
  env: Record<string, string | undefined>,
  key: string,
  issues: string[],
): string {
  const value = env[key]?.trim();
  if (!value) {
    issues.push(`${key} is required`);
    return "";
  }
  return value;
}

function readSnowflake(
  env: Record<string, string | undefined>,
  key: string,
  issues: string[],
): string {
  const value = readRequired(env, key, issues);
  if (value && !SNOWFLAKE_PATTERN.test(value)) {
    issues.push(`${key} must be a numeric Discord ID (17-20 digits)`);
  }
  return value;
}

function validateUrl(
  value: string,
  key: string,
  protocols: readonly string[],
  issues: string[],
): void {
  if (!value) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    issues.push(`${key} must be a valid URL (${protocols.join(" or ")})`);
    return;
  }
  if (!protocols.includes(parsed.protocol)) {
    issues.push(`${key} must use one of: ${protocols.join(", ")}`);
  }
}

function parseHouseRoleIds(raw: string, key: string, issues: string[]): Record<string, string> {
  if (!raw) {
    return {};
  }
  const houses: Record<string, string> = {};
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length === 0) {
    issues.push(`${key} must contain at least one name:roleId pair`);
    return houses;
  }

  for (const entry of entries) {
    const colonIndex = entry.indexOf(":");
    if (
      colonIndex <= 0 ||
      colonIndex === entry.length - 1 ||
      entry.indexOf(":", colonIndex + 1) !== -1
    ) {
      issues.push(`${key} entry "${entry}" must follow the format name:roleId`);
      continue;
    }

    const name = entry.slice(0, colonIndex).trim().toLowerCase();
    const roleId = entry.slice(colonIndex + 1).trim();

    if (!HOUSE_NAME_PATTERN.test(name)) {
      issues.push(
        `${key} house name "${name}" must use lowercase letters, digits, hyphens, or underscores`,
      );
      continue;
    }
    if (!SNOWFLAKE_PATTERN.test(roleId)) {
      issues.push(`${key} role ID for "${name}" must be a numeric Discord ID (17-20 digits)`);
      continue;
    }
    if (Object.hasOwn(houses, name)) {
      issues.push(`${key} contains duplicate house name "${name}"`);
      continue;
    }
    houses[name] = roleId;
  }

  return houses;
}

function parseEnabledModules(raw: string | undefined, issues: string[]): ModuleName[] {
  if (raw === undefined) {
    return [...ALL_MODULES];
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return [];
  }

  const enabled: ModuleName[] = [];
  const seen = new Set<string>();

  for (const part of trimmed.split(",")) {
    const name = part.trim().toLowerCase();
    if (!name) {
      continue;
    }
    if (!MODULE_SET.has(name)) {
      issues.push(
        `ENABLED_MODULES contains unknown module "${name}" (valid: ${ALL_MODULES.join(", ")})`,
      );
      continue;
    }
    if (!seen.has(name)) {
      seen.add(name);
      enabled.push(name as ModuleName);
    }
  }

  return enabled;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): BotConfig {
  const issues: string[] = [];

  const token = readRequired(env, "HIUMATHY_TOKEN", issues);
  const databaseUrl = readRequired(env, "DATABASE_URL", issues);
  validateUrl(databaseUrl, "DATABASE_URL", ["postgres:", "postgresql:"], issues);

  const llmBaseUrl = readRequired(env, "LLM_BASE_URL", issues);
  validateUrl(llmBaseUrl, "LLM_BASE_URL", ["http:", "https:"], issues);

  const llmModel = readRequired(env, "LLM_MODEL", issues);
  const llmApiKey = env.LLM_API_KEY?.trim() || undefined;

  const officersRoleId = readSnowflake(env, "OFFICERS_ROLE_ID", issues);
  const membersRoleId = readSnowflake(env, "MEMBERS_ROLE_ID", issues);
  const actionLogChannelId = readSnowflake(env, "ACTION_LOG_CHANNEL_ID", issues);
  const announcementsChannelId = readSnowflake(env, "ANNOUNCEMENTS_CHANNEL_ID", issues);
  const announcementScreeningChannelId = readSnowflake(
    env,
    "ANNOUNCEMENT_SCREENING_CHANNEL_ID",
    issues,
  );
  const bulletinChannelId = readSnowflake(env, "SASE_BULLETIN_CHANNEL_ID", issues);
  const formsChannelId = readSnowflake(env, "SASE_FORMS_CHANNEL_ID", issues);

  const rawHouseRoles = readRequired(env, "HOUSE_ROLE_IDS", issues);
  const houseRoles = parseHouseRoleIds(rawHouseRoles, "HOUSE_ROLE_IDS", issues);
  // Optional until registry (#21) needs house leaders.
  const rawHouseLeaderRoles = env.HOUSE_LEADER_ROLE_IDS?.trim() ?? "";
  const houseLeaderRoles = parseHouseRoleIds(rawHouseLeaderRoles, "HOUSE_LEADER_ROLE_IDS", issues);

  const enabledModules = parseEnabledModules(env.ENABLED_MODULES, issues);

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }

  return {
    token,
    databaseUrl,
    llm: {
      baseUrl: llmBaseUrl,
      model: llmModel,
      ...(llmApiKey !== undefined ? { apiKey: llmApiKey } : {}),
    },
    roles: {
      officers: officersRoleId,
      members: membersRoleId,
      houses: houseRoles,
      houseLeaders: houseLeaderRoles,
    },
    channels: {
      actionLog: actionLogChannelId,
      announcements: announcementsChannelId,
      announcementScreening: announcementScreeningChannelId,
      bulletin: bulletinChannelId,
      forms: formsChannelId,
    },
    enabledModules,
  };
}
