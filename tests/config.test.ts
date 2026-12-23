import { describe, expect, test } from "bun:test";

import { ALL_MODULES, ConfigError, isEmailAddress, loadConfig } from "../src/core/config.ts";

function makeValidEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    HIUMATHY_TOKEN: "test-bot-token-value",
    DATABASE_URL: "postgres://postgres:secret-pass@localhost:5432/hiumathy",
    LLM_BASE_URL: "https://api.example.com/v1",
    LLM_MODEL: "test-model",
    OFFICERS_ROLE_ID: "100000000000000001",
    MEMBERS_ROLE_ID: "100000000000000002",
    ACTION_LOG_CHANNEL_ID: "100000000000000003",
    ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
    ANNOUNCEMENT_SCREENING_CHANNEL_ID: "100000000000000005",
    SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
    SASE_FORMS_CHANNEL_ID: "100000000000000008",
    HOUSE_ROLE_IDS: "pokemon:100000000000000010, kirby:100000000000000011",
    HOUSE_LEADER_ROLE_IDS: "pokemon:100000000000000020, kirby:100000000000000021",
    ...overrides,
  };
}

describe("loadConfig", () => {
  test("loads all required values and enables all modules by default", () => {
    const config = loadConfig(makeValidEnv());

    expect(config).toEqual({
      token: "test-bot-token-value",
      databaseUrl: "postgres://postgres:secret-pass@localhost:5432/hiumathy",
      llm: {
        baseUrl: "https://api.example.com/v1",
        model: "test-model",
      },
      roles: {
        officers: "100000000000000001",
        members: "100000000000000002",
        houses: {
          pokemon: "100000000000000010",
          kirby: "100000000000000011",
        },
        houseLeaders: {
          pokemon: "100000000000000020",
          kirby: "100000000000000021",
        },
      },
      channels: {
        actionLog: "100000000000000003",
        announcements: "100000000000000004",
        announcementScreening: "100000000000000005",
        bulletin: "100000000000000007",
        forms: "100000000000000008",
      },
      enabledModules: [...ALL_MODULES],
    });
  });

  test("includes optional LLM_API_KEY when set and omits it when blank", () => {
    const withKey = loadConfig(makeValidEnv({ LLM_API_KEY: "sk-test-123" }));
    expect(withKey.llm.apiKey).toBe("sk-test-123");

    const blankKey = loadConfig(makeValidEnv({ LLM_API_KEY: "   " }));
    expect(blankKey.llm.apiKey).toBeUndefined();
  });

  test("fails fast with a clear message listing all missing required variables", () => {
    let thrown: unknown;
    try {
      loadConfig({});
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(ConfigError);
    const error = thrown as ConfigError;
    expect(error.issues).toEqual([
      "HIUMATHY_TOKEN is required",
      "DATABASE_URL is required",
      "LLM_BASE_URL is required",
      "LLM_MODEL is required",
      "OFFICERS_ROLE_ID is required",
      "MEMBERS_ROLE_ID is required",
      "ACTION_LOG_CHANNEL_ID is required",
      "ANNOUNCEMENTS_CHANNEL_ID is required",
      "ANNOUNCEMENT_SCREENING_CHANNEL_ID is required",
      "SASE_BULLETIN_CHANNEL_ID is required",
      "SASE_FORMS_CHANNEL_ID is required",
      "HOUSE_ROLE_IDS is required",
    ]);
  });

  test("rejects non-postgres DATABASE_URL without leaking its value", () => {
    const badDbUrl = "sqlite:///super-secret-password.db";
    let thrown: unknown;
    try {
      loadConfig(makeValidEnv({ DATABASE_URL: badDbUrl }));
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(ConfigError);
    const error = thrown as ConfigError;
    expect(error.issues).toEqual(["DATABASE_URL must use one of: postgres:, postgresql:"]);
    expect(error.message).not.toContain("super-secret-password");
  });

  test("rejects malformed Discord snowflake IDs and house role mappings", () => {
    let thrown: unknown;
    try {
      loadConfig(
        makeValidEnv({
          OFFICERS_ROLE_ID: "not-a-snowflake",
          ANNOUNCEMENTS_CHANNEL_ID: "bad-announcement-id",
          ANNOUNCEMENT_SCREENING_CHANNEL_ID: "bad-screening-id",
          HOUSE_ROLE_IDS: "pokemon:bad-id,broken-entry",
          HOUSE_LEADER_ROLE_IDS: "kirby:also-bad",
        }),
      );
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(ConfigError);
    const error = thrown as ConfigError;
    expect(error.issues).toEqual([
      "OFFICERS_ROLE_ID must be a numeric Discord ID (17-20 digits)",
      "ANNOUNCEMENTS_CHANNEL_ID must be a numeric Discord ID (17-20 digits)",
      "ANNOUNCEMENT_SCREENING_CHANNEL_ID must be a numeric Discord ID (17-20 digits)",
      'HOUSE_ROLE_IDS role ID for "pokemon" must be a numeric Discord ID (17-20 digits)',
      'HOUSE_ROLE_IDS entry "broken-entry" must follow the format name:roleId',
      'HOUSE_LEADER_ROLE_IDS role ID for "kirby" must be a numeric Discord ID (17-20 digits)',
    ]);
  });

  test("leaves house leader roles empty when HOUSE_LEADER_ROLE_IDS is unset or blank", () => {
    const unset = loadConfig(makeValidEnv({ HOUSE_LEADER_ROLE_IDS: undefined }));
    const blank = loadConfig(makeValidEnv({ HOUSE_LEADER_ROLE_IDS: "  " }));
    expect(unset.roles.houseLeaders).toEqual({});
    expect(blank.roles.houseLeaders).toEqual({});
  });

  test("names HOUSE_LEADER_ROLE_IDS in empty, badly named and duplicate house errors", () => {
    const issuesFor = (value: string): readonly string[] => {
      try {
        loadConfig(makeValidEnv({ HOUSE_LEADER_ROLE_IDS: value }));
      } catch (err) {
        return (err as ConfigError).issues;
      }
      return [];
    };

    expect(issuesFor(" , ")).toEqual([
      "HOUSE_LEADER_ROLE_IDS must contain at least one name:roleId pair",
    ]);
    expect(issuesFor("poke mon:100000000000000020")).toEqual([
      'HOUSE_LEADER_ROLE_IDS house name "poke mon" must use lowercase letters, digits, hyphens, or underscores',
    ]);
    expect(issuesFor("kirby:100000000000000020,Kirby:100000000000000021")).toEqual([
      'HOUSE_LEADER_ROLE_IDS contains duplicate house name "kirby"',
    ]);
  });

  describe("paid-member sync settings", () => {
    const PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nZmFrZS1rZXk=\n-----END PRIVATE KEY-----\n";
    const paidMemberEnv = {
      PAID_MEMBERS_SHEET_ID: "fake-sheet-id",
      PAID_MEMBERS_SCHOOL_YEAR: "2026-27",
      MEMBER_HASH_KEY: "k".repeat(32),
      GOOGLE_SERVICE_ACCOUNT_EMAIL: "bot@example-project.iam.gserviceaccount.com",
      GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: PRIVATE_KEY,
    };

    function issuesFor(overrides: Record<string, string | undefined>): readonly string[] {
      try {
        loadConfig(makeValidEnv({ ...paidMemberEnv, ...overrides }));
      } catch (err) {
        return (err as ConfigError).issues;
      }
      return [];
    }

    test("loads the sheet, school year, hash key and service account when all are set", () => {
      const config = loadConfig(makeValidEnv(paidMemberEnv));

      expect(config.paidMembers).toEqual({
        sheetId: "fake-sheet-id",
        schoolYear: "2026-27",
        hashKey: "k".repeat(32),
        serviceAccount: {
          email: "bot@example-project.iam.gserviceaccount.com",
          privateKey: PRIVATE_KEY,
        },
      });
    });

    test("turns the sync off, without an error, when none are set", () => {
      const config = loadConfig(makeValidEnv());
      expect(config.paidMembers).toBeUndefined();
    });

    test("reads a private key written on one line with \\n escapes", () => {
      const oneLine = PRIVATE_KEY.replaceAll("\n", "\\n");
      const config = loadConfig(
        makeValidEnv({ ...paidMemberEnv, GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: oneLine }),
      );
      expect(config.paidMembers?.serviceAccount.privateKey).toBe(PRIVATE_KEY);
    });

    test("names each missing setting when only some are set", () => {
      expect(
        issuesFor({ PAID_MEMBERS_SCHOOL_YEAR: undefined, GOOGLE_SERVICE_ACCOUNT_EMAIL: " " }),
      ).toEqual([
        "PAID_MEMBERS_SCHOOL_YEAR is required when the paid-member sync is configured",
        "GOOGLE_SERVICE_ACCOUNT_EMAIL is required when the paid-member sync is configured",
      ]);
    });

    test("rejects a malformed school year, short hash key and non-PEM key without values", () => {
      const issues = issuesFor({
        PAID_MEMBERS_SCHOOL_YEAR: "2026-28",
        MEMBER_HASH_KEY: "too-short-secret",
        GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "not-a-pem-secret",
      });
      expect(issues).toEqual([
        "PAID_MEMBERS_SCHOOL_YEAR must be a school year like 2026-27",
        "MEMBER_HASH_KEY must be at least 32 characters",
        "GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY must be a PEM private key",
      ]);
      expect(issues.join(" ")).not.toContain("secret");
    });
  });

  describe("registry settings", () => {
    test("loads the paid-member role when it is set", () => {
      const config = loadConfig(makeValidEnv({ PAID_MEMBER_ROLE_ID: "100000000000000030" }));
      expect(config.registry).toEqual({ paidMemberRoleId: "100000000000000030" });
    });

    test("turns /register off, without an error, when it is not set", () => {
      expect(loadConfig(makeValidEnv()).registry).toBeUndefined();
    });

    test("rejects a paid-member role that is not a Discord ID", () => {
      expect(() => loadConfig(makeValidEnv({ PAID_MEMBER_ROLE_ID: "paid" }))).toThrow(
        "PAID_MEMBER_ROLE_ID must be a numeric Discord ID (17-20 digits)",
      );
    });
  });

  describe("email sender settings", () => {
    const emailEnv = { BREVO_API_KEY: "fake-brevo-key", EMAIL_SENDER_ADDRESS: "bot@example.org" };

    function issuesFor(overrides: Record<string, string | undefined>): readonly string[] {
      try {
        loadConfig(makeValidEnv({ ...emailEnv, ...overrides }));
      } catch (err) {
        return (err as ConfigError).issues;
      }
      return [];
    }

    test("loads the API key and sender address when both are set", () => {
      const config = loadConfig(makeValidEnv(emailEnv));
      expect(config.email).toEqual({ apiKey: "fake-brevo-key", senderAddress: "bot@example.org" });
    });

    test("turns email off, without an error, when neither is set", () => {
      expect(loadConfig(makeValidEnv()).email).toBeUndefined();
    });

    test("names the missing setting when only one is set", () => {
      expect(issuesFor({ BREVO_API_KEY: " " })).toEqual([
        "BREVO_API_KEY is required when the email sender is configured",
      ]);
      expect(issuesFor({ EMAIL_SENDER_ADDRESS: undefined })).toEqual([
        "EMAIL_SENDER_ADDRESS is required when the email sender is configured",
      ]);
    });

    test("rejects a sender address that is not an email address", () => {
      expect(issuesFor({ EMAIL_SENDER_ADDRESS: "not-an-address" })).toEqual([
        "EMAIL_SENDER_ADDRESS must be an email address",
      ]);
    });
  });

  test("supports enabling a subset or zero feature modules and rejects unknown module names", () => {
    const subset = loadConfig(makeValidEnv({ ENABLED_MODULES: "ai, points, ai" }));
    expect(subset.enabledModules).toEqual(["ai", "points"]);

    const none = loadConfig(makeValidEnv({ ENABLED_MODULES: "" }));
    expect(none.enabledModules).toEqual([]);

    let thrown: unknown;
    try {
      loadConfig(makeValidEnv({ ENABLED_MODULES: "ai,unknown_feature" }));
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).issues).toEqual([
      'ENABLED_MODULES contains unknown module "unknown_feature" (valid: ai, registry, points, announcements, meetings)',
    ]);
  });
});

describe("isEmailAddress", () => {
  test.each([
    ["alex.example@mavs.uta.edu", true],
    ["Alex.Example@GMAIL.com", true],
    ["alex@uta.edu", true],
    ["alex", false],
    ["@mavs.uta.edu", false],
    ["alex@localhost", false],
    ["alex example@mavs.uta.edu", false],
  ])("%s is %p", (email, expected) => {
    expect(isEmailAddress(email)).toBe(expected);
  });
});
