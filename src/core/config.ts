export const ALL_MODULES = ["ai", "registry", "points", "announcements", "meetings"] as const;

export type ModuleName = (typeof ALL_MODULES)[number];

const MODULE_SET: ReadonlySet<string> = new Set(ALL_MODULES);
const SNOWFLAKE_PATTERN = /^\d{17,20}$/;
const HOUSE_NAME_PATTERN = /^[a-z0-9_-]+$/;
const SCHOOL_YEAR_PATTERN = /^(\d{4})-(\d{2})$/;
const MIN_HASH_KEY_LENGTH = 32;
const PAID_MEMBER_KEYS = [
  "PAID_MEMBERS_SHEET_ID",
  "PAID_MEMBERS_SCHOOL_YEAR",
  "MEMBER_HASH_KEY",
  "GOOGLE_SERVICE_ACCOUNT_EMAIL",
  "GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY",
] as const;
const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ServiceAccount {
  readonly email: string;
  // PKCS#8 PEM, as in the service account's JSON key file.
  readonly privateKey: string;
}

export interface PaidMembersConfig {
  // This school year's spreadsheet. Officers start a new one each year and update both values.
  readonly sheetId: string;
  readonly schoolYear: string;
  // HMAC key for student emails and MavIDs.
  readonly hashKey: string;
  readonly serviceAccount: ServiceAccount;
}

// Brevo, for /register codes (#19). The sender's domain needs Brevo's DNS records.
export interface EmailConfig {
  readonly apiKey: string;
  readonly senderAddress: string;
}

// /register (#19). It also needs the paid-member and email settings.
export interface RegistryConfig {
  // Given by /register. Separate from `members`, which everyone gets on joining.
  readonly paidMemberRoleId: string;
}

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
  // Unset when none of its variables are, e.g. on a test server with no Google account.
  readonly paidMembers?: PaidMembersConfig;
  // Unset when none of its variables are; nothing can be emailed then.
  readonly email?: EmailConfig;
  // Unset when PAID_MEMBER_ROLE_ID is; /register is off then.
  readonly registry?: RegistryConfig;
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

// "2026-27": the second year must follow the first.
function isSchoolYear(value: string): boolean {
  const match = SCHOOL_YEAR_PATTERN.exec(value);
  return match !== null && (Number(match[1]) + 1) % 100 === Number(match[2]);
}

// All or nothing: none set turns the sync off, so other features run without Google access.
function parsePaidMembers(
  env: Record<string, string | undefined>,
  issues: string[],
): PaidMembersConfig | undefined {
  if (PAID_MEMBER_KEYS.every((key) => !env[key]?.trim())) {
    return undefined;
  }
  const values: Partial<Record<(typeof PAID_MEMBER_KEYS)[number], string>> = {};
  for (const key of PAID_MEMBER_KEYS) {
    const value = env[key]?.trim();
    if (value) {
      values[key] = value;
    } else {
      issues.push(`${key} is required when the paid-member sync is configured`);
    }
  }
  const schoolYear = values.PAID_MEMBERS_SCHOOL_YEAR ?? "";
  if (schoolYear && !isSchoolYear(schoolYear)) {
    issues.push("PAID_MEMBERS_SCHOOL_YEAR must be a school year like 2026-27");
  }
  const hashKey = values.MEMBER_HASH_KEY ?? "";
  if (hashKey && hashKey.length < MIN_HASH_KEY_LENGTH) {
    issues.push(`MEMBER_HASH_KEY must be at least ${MIN_HASH_KEY_LENGTH} characters`);
  }
  // A .env file holds the key on one line, with its line breaks written as \n.
  const privateKey = `${(values.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY ?? "").replaceAll("\\n", "\n").trim()}\n`;
  if (
    values.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY &&
    !privateKey.startsWith("-----BEGIN PRIVATE KEY-----")
  ) {
    issues.push("GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY must be a PEM private key");
  }
  return {
    sheetId: values.PAID_MEMBERS_SHEET_ID ?? "",
    schoolYear,
    hashKey,
    serviceAccount: { email: values.GOOGLE_SERVICE_ACCOUNT_EMAIL ?? "", privateKey },
  };
}

// For an address already trimmed.
export function isEmailAddress(address: string): boolean {
  return EMAIL_ADDRESS_PATTERN.test(address);
}

// Both or neither, like the paid-member settings.
function parseEmail(
  env: Record<string, string | undefined>,
  issues: string[],
): EmailConfig | undefined {
  const apiKey = env.BREVO_API_KEY?.trim();
  const senderAddress = env.EMAIL_SENDER_ADDRESS?.trim();
  if (!apiKey && !senderAddress) {
    return undefined;
  }
  if (!apiKey) {
    issues.push("BREVO_API_KEY is required when the email sender is configured");
  }
  if (!senderAddress) {
    issues.push("EMAIL_SENDER_ADDRESS is required when the email sender is configured");
  } else if (!isEmailAddress(senderAddress)) {
    issues.push("EMAIL_SENDER_ADDRESS must be an email address");
  }
  // With an issue added, loadConfig throws, so nothing is returned to use.
  return apiKey && senderAddress ? { apiKey, senderAddress } : undefined;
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
  const paidMembers = parsePaidMembers(env, issues);
  const email = parseEmail(env, issues);
  const paidMemberRoleId = env.PAID_MEMBER_ROLE_ID?.trim()
    ? readSnowflake(env, "PAID_MEMBER_ROLE_ID", issues)
    : undefined;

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
    ...(paidMembers !== undefined ? { paidMembers } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(paidMemberRoleId !== undefined ? { registry: { paidMemberRoleId } } : {}),
  };
}
