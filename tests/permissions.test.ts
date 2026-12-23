import { describe, expect, test } from "bun:test";
import { Collection, type GuildMember } from "discord.js";

import {
  canApprovePoints,
  isCredited,
  isGroupLead,
  isHouseLeader,
  isOfficer,
  memberRoleIds,
} from "../src/core/permissions.ts";

const OFFICER_ROLE = "100000000000000001";
const MEMBER_ROLE = "100000000000000002";
const POKEMON_LEADER_ROLE = "100000000000000020";
const KIRBY_LEADER_ROLE = "100000000000000021";
const GROUP_LEAD_ROLE = "100000000000000030";
const HOUSE_LEADERS = { pokemon: POKEMON_LEADER_ROLE, kirby: KIRBY_LEADER_ROLE };

describe("isOfficer", () => {
  test("is true only for someone with the officers role ID", () => {
    expect(isOfficer([MEMBER_ROLE, OFFICER_ROLE], OFFICER_ROLE)).toBe(true);
    expect(isOfficer([MEMBER_ROLE], OFFICER_ROLE)).toBe(false);
    expect(isOfficer([], OFFICER_ROLE)).toBe(false);
  });
});

describe("isHouseLeader", () => {
  test("is true for the leader role of that house", () => {
    expect(isHouseLeader([POKEMON_LEADER_ROLE], HOUSE_LEADERS, "pokemon")).toBe(true);
  });

  test("is false for another house's leader, a member, or an unknown house", () => {
    expect(isHouseLeader([KIRBY_LEADER_ROLE], HOUSE_LEADERS, "pokemon")).toBe(false);
    expect(isHouseLeader([MEMBER_ROLE], HOUSE_LEADERS, "pokemon")).toBe(false);
    expect(isHouseLeader([POKEMON_LEADER_ROLE], HOUSE_LEADERS, "zelda")).toBe(false);
  });
});

describe("isGroupLead", () => {
  test("is true only for someone with the group's lead role ID", () => {
    expect(isGroupLead([MEMBER_ROLE, GROUP_LEAD_ROLE], GROUP_LEAD_ROLE)).toBe(true);
    expect(isGroupLead([MEMBER_ROLE], GROUP_LEAD_ROLE)).toBe(false);
  });
});

describe("isCredited", () => {
  const submitter = "200000000000000001";
  const tagged = "200000000000000002";
  const officer = "200000000000000003";

  test("is true for the submitter and anyone tagged on the item", () => {
    expect(isCredited(submitter, [submitter, tagged])).toBe(true);
    expect(isCredited(tagged, [submitter, tagged])).toBe(true);
  });

  test("is false for someone not credited", () => {
    expect(isCredited(officer, [submitter, tagged])).toBe(false);
  });
});

describe("canApprovePoints", () => {
  const submitter = "200000000000000001";
  const tagged = "200000000000000002";
  const officer = "200000000000000003";
  const credited = [submitter, tagged];

  test("is true for an officer who is not credited", () => {
    expect(canApprovePoints(officer, [OFFICER_ROLE], OFFICER_ROLE, credited)).toBe(true);
  });

  test("is false for an officer who submitted or is tagged on the item", () => {
    expect(canApprovePoints(submitter, [OFFICER_ROLE], OFFICER_ROLE, credited)).toBe(false);
    expect(canApprovePoints(tagged, [OFFICER_ROLE], OFFICER_ROLE, credited)).toBe(false);
  });

  test("is false for a non-officer", () => {
    expect(canApprovePoints(officer, [MEMBER_ROLE], OFFICER_ROLE, credited)).toBe(false);
  });
});

describe("memberRoleIds", () => {
  test("reads role IDs from an uncached member's role list", () => {
    expect(
      memberRoleIds({
        roles: [OFFICER_ROLE, MEMBER_ROLE],
      } as unknown as GuildMember),
    ).toEqual([OFFICER_ROLE, MEMBER_ROLE]);
  });

  test("reads role IDs from a cached member's role cache", () => {
    const cache = new Collection([
      [OFFICER_ROLE, {}],
      [MEMBER_ROLE, {}],
    ]);
    expect(memberRoleIds({ roles: { cache } } as unknown as GuildMember)).toEqual([
      OFFICER_ROLE,
      MEMBER_ROLE,
    ]);
  });

  test("is empty when there is no member", () => {
    expect(memberRoleIds(null)).toEqual([]);
  });
});
