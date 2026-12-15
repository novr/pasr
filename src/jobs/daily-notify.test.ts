import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockKv, createTestConfig } from "../test/mock-kv";
import { createMockD1 } from "../test/mock-d1";
import { createAbsence } from "../db/absence-repository";
import { upsertMemberMaster } from "../db/member-master-repository";
import { readLastRunSummary } from "../state/kv";
import * as jpHolidays from "../domain/jp-holidays";
import * as jstDate from "../domain/jst-date";
import { runDailyNotify } from "./daily-notify";

const {
  postChannelMessageMock,
  updateChannelMessageMock,
  openDirectMessageMock,
  syncPasrUsersUsergroupMock
} = vi.hoisted(() => ({
  postChannelMessageMock: vi.fn(async () => ({ ok: true, ts: "123.456" })),
  updateChannelMessageMock: vi.fn(async () => ({ ok: true, ts: "123.456" })),
  openDirectMessageMock: vi.fn(async () => "D_DM"),
  syncPasrUsersUsergroupMock: vi.fn(async () => undefined)
}));

vi.mock("../slack/api", () => ({
  slackApi: {
    postChannelMessage: postChannelMessageMock,
    updateChannelMessage: updateChannelMessageMock,
    openDirectMessage: openDirectMessageMock
  }
}));

vi.mock("../slack/usergroup", () => ({
  syncPasrUsersUsergroup: syncPasrUsersUsergroupMock
}));

describe("runDailyNotify", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-24T00:30:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips inactive users and deletes ended absences", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U_ACTIVE",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await upsertMemberMaster(config, {
      targetUser: "U_INACTIVE",
      active: false,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U_ACTIVE",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });
    await createAbsence(config, {
      targetUser: "U_INACTIVE",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });
    await createAbsence(config, {
      targetUser: "U_ACTIVE",
      startDate: "2026-06-20",
      endDate: "2026-06-23",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_test", trigger: "manual" });

    expect(result.processed).toBe(3);
    expect(result.skipped).toBe(1);
    expect(result.skipReasons.inactive_user_master).toBe(1);
    expect(result.deleted).toBe(1);
    expect(postChannelMessageMock).toHaveBeenCalled();
  });

  it("isolates notify errors and continues", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C_FAIL", "C_OK"],
      notifyUsers: [],
      absenceType: "absence"
    });
    postChannelMessageMock.mockImplementation(async (...args: unknown[]) => {
      const channel = args[1] as string;
      if (channel === "C_FAIL") throw new Error("channel failed");
      return { ok: true, ts: "123.456" };
    });

    const result = await runDailyNotify(config, { runId: "run_test2", trigger: "manual" });

    expect(result.errors).toBe(1);
    expect(result.sent).toBe(1);
  });

  it("skips empty channel notifications when notify_when_empty is off", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-25",
      endDate: "2026-06-25",
      notifyChannels: ["C_EMPTY_OFF", "C_EMPTY_ON"],
      notifyUsers: [],
      absenceType: "absence"
    });
    const { upsertChannelNotifySetting } = await import("../db/channel-notify-repository");
    await upsertChannelNotifySetting(config, "C_EMPTY_OFF", false, "U_ADMIN");
    await upsertChannelNotifySetting(config, "C_EMPTY_ON", true, "U_ADMIN");

    const result = await runDailyNotify(config, { runId: "run_empty_off", trigger: "manual" });

    expect(result.todayAbsenceCount).toBe(0);
    expect(postChannelMessageMock).toHaveBeenCalledTimes(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_EMPTY_ON", expect.anything());
    expect(result.sent).toBe(1);
  });

  it("skips notice channels when org default notify_when_empty is off", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv, {
      notifyEmptyDefault: false,
      noticeChannels: ["C_ORG_OFF"]
    });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-25",
      endDate: "2026-06-25",
      notifyChannels: ["C_ORG_OFF"],
      notifyUsers: [],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_org_off", trigger: "manual" });

    expect(result.todayAbsenceCount).toBe(0);
    expect(postChannelMessageMock).not.toHaveBeenCalled();
    expect(result.sent).toBe(0);
  });

  it("notifies notice channels on empty days when channel_notify_settings table is missing", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv, {
      db: createMockD1({ includeChannelNotifySettings: false }),
      noticeChannels: ["C_NOTICE"]
    });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-25",
      endDate: "2026-06-25",
      notifyChannels: ["C_PRE_MIGRATE"],
      notifyUsers: [],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_pre_migrate", trigger: "manual" });

    expect(result.errors).toBe(0);
    expect(postChannelMessageMock).toHaveBeenCalledTimes(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_NOTICE", expect.anything());
    expect(result.sent).toBe(1);
  });

  it("does not fan out empty notifications to absence notify_channels alone", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-25",
      endDate: "2026-06-25",
      notifyChannels: ["C_PERSONAL"],
      notifyUsers: [],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_no_absence_fanout", trigger: "manual" });

    expect(result.todayAbsenceCount).toBe(0);
    expect(postChannelMessageMock).not.toHaveBeenCalled();
    expect(result.sent).toBe(0);
  });

  it("notifies notice channels on empty days", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv, { noticeChannels: ["C_NOTICE"] });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-25",
      endDate: "2026-06-25",
      notifyChannels: ["C_PERSONAL"],
      notifyUsers: [],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_notice_empty", trigger: "manual" });

    expect(result.todayAbsenceCount).toBe(0);
    expect(postChannelMessageMock).toHaveBeenCalledTimes(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_NOTICE", expect.anything());
    expect(result.sent).toBe(1);
  });

  it("does not post empty channel notices on DM-only days", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv, { noticeChannels: ["C_NOTICE"] });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: [],
      notifyUsers: ["U2"],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_dm_only_day", trigger: "manual" });

    expect(result.todayAbsenceCount).toBe(1);
    expect(result.sentChannels).toBe(0);
    expect(result.sentDms).toBe(1);
    expect(postChannelMessageMock).toHaveBeenCalledTimes(1);
    expect(openDirectMessageMock).toHaveBeenCalledWith(expect.anything(), "U2");
    expect(postChannelMessageMock).not.toHaveBeenCalledWith(
      expect.anything(),
      "C_NOTICE",
      expect.anything()
    );
  });

  it("notifies override-only channels when no valid absence records exist on empty days", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-25",
      endDate: "2026-06-25",
      notifyChannels: [],
      notifyUsers: [],
      absenceType: "absence"
    });
    const { upsertChannelNotifySetting } = await import("../db/channel-notify-repository");
    await upsertChannelNotifySetting(config, "C_OVERRIDE_ONLY", true, "U_ADMIN");

    const result = await runDailyNotify(config, { runId: "run_override_only", trigger: "manual" });

    expect(result.todayAbsenceCount).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.skipReasons.missing_notify_channels).toBe(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_OVERRIDE_ONLY", expect.anything());
    expect(result.sent).toBe(1);
  });

  it("counts DM deliveries in result.sent", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: ["U2"],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_dm_sent", trigger: "manual" });

    expect(result.sent).toBe(2);
    expect(result.sentChannels).toBe(1);
    expect(result.sentDms).toBe(1);
    expect(openDirectMessageMock).toHaveBeenCalledWith(expect.anything(), "U2");
  });

  it("records ops failures in last summary errors", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv, { opsChannelId: "C_OPS" });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });
    postChannelMessageMock.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === "C_OPS") throw new Error("not_in_channel");
      return { ok: true, ts: "123.456" };
    });

    const result = await runDailyNotify(config, { runId: "run_ops_fail", trigger: "scheduled" });
    const summary = await readLastRunSummary(config);

    expect(result.errors).toBe(1);
    expect(summary?.errors).toBe(1);
  });

  it("posts ops report only for scheduled trigger", async () => {
    const kvManual = createMockKv();
    const configManual = createTestConfig(kvManual, { opsChannelId: "C_OPS" });
    await upsertMemberMaster(configManual, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(configManual, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });

    await runDailyNotify(configManual, { runId: "run_manual", trigger: "manual" });
    expect(postChannelMessageMock).not.toHaveBeenCalledWith(expect.anything(), "C_OPS", expect.anything());

    postChannelMessageMock.mockClear();
    const kvScheduled = createMockKv();
    const configScheduled = createTestConfig(kvScheduled, { opsChannelId: "C_OPS" });
    await upsertMemberMaster(configScheduled, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(configScheduled, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });
    await runDailyNotify(configScheduled, { runId: "run_scheduled", trigger: "scheduled" });
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_OPS", expect.anything());
  });

  it("posts ops report on weekend scheduled without notifications or last summary update", async () => {
    const weekdaySpy = vi.spyOn(jstDate, "isWeekdayInJst").mockReturnValue(false);
    const kv = createMockKv();
    const config = createTestConfig(kv, { opsChannelId: "C_OPS" });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: ["U2"],
      absenceType: "absence"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-20",
      endDate: "2026-06-23",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_weekend_ops", trigger: "scheduled" });

    expect(result.sent).toBe(0);
    expect(result.deleted).toBe(0);
    expect(postChannelMessageMock).toHaveBeenCalledTimes(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_OPS", expect.anything());
    expect(postChannelMessageMock).not.toHaveBeenCalledWith(expect.anything(), "C1", expect.anything());
    expect(openDirectMessageMock).not.toHaveBeenCalled();
    expect(await readLastRunSummary(config)).toBeUndefined();
    weekdaySpy.mockRestore();
  });

  it("posts ops report on holiday scheduled without notifications or last summary update", async () => {
    const skipSpy = vi.spyOn(jpHolidays, "getScheduledSkipReason").mockImplementation((trigger) =>
      trigger === "scheduled" ? "holiday" : undefined
    );
    const kv = createMockKv();
    const config = createTestConfig(kv, { opsChannelId: "C_OPS" });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: ["U2"],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_holiday_ops", trigger: "scheduled" });

    expect(result.sent).toBe(0);
    expect(result.deleted).toBe(0);
    expect(postChannelMessageMock).toHaveBeenCalledTimes(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_OPS", expect.anything());
    expect(postChannelMessageMock).not.toHaveBeenCalledWith(expect.anything(), "C1", expect.anything());
    expect(openDirectMessageMock).not.toHaveBeenCalled();
    expect(await readLastRunSummary(config)).toBeUndefined();
    skipSpy.mockRestore();
  });

  it("posts ops report on data_stale scheduled without notifications or last summary update", async () => {
    const skipSpy = vi.spyOn(jpHolidays, "getScheduledSkipReason").mockImplementation((trigger) =>
      trigger === "scheduled" ? "data_stale" : undefined
    );
    const kv = createMockKv();
    const config = createTestConfig(kv, { opsChannelId: "C_OPS" });
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: ["U2"],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_stale_ops", trigger: "scheduled" });

    expect(result.sent).toBe(0);
    expect(result.deleted).toBe(0);
    expect(postChannelMessageMock).toHaveBeenCalledTimes(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C_OPS", expect.anything());
    expect(postChannelMessageMock).not.toHaveBeenCalledWith(expect.anything(), "C1", expect.anything());
    expect(openDirectMessageMock).not.toHaveBeenCalled();
    expect(await readLastRunSummary(config)).toBeUndefined();
    skipSpy.mockRestore();
  });

  it("still notifies on weekend when trigger is manual", async () => {
    const weekdaySpy = vi.spyOn(jstDate, "isWeekdayInJst").mockReturnValue(false);
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U1",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });

    const result = await runDailyNotify(config, { runId: "run_weekend_manual", trigger: "manual" });

    expect(result.sent).toBe(1);
    expect(postChannelMessageMock).toHaveBeenCalledWith(expect.anything(), "C1", expect.anything());
    weekdaySpy.mockRestore();
  });

  it("puts the start time on the start day and the end time on the end day", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv);
    await upsertMemberMaster(config, {
      targetUser: "U_TIME",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U_TIME",
      startDate: "2026-06-24",
      endDate: "2026-06-26",
      startTime: "18:00",
      endTime: "13:00",
      notifyChannels: ["C_TIME"],
      notifyUsers: ["U_WATCH"],
      note: "早退",
      absenceType: "absence"
    });

    const textFor = (channel: string): string => {
      const calls = postChannelMessageMock.mock.calls as unknown[][];
      const call = calls.find((entry) => entry[1] === channel);
      return String(call?.[2] ?? "");
    };

    await runDailyNotify(config, { runId: "run_time_start", trigger: "manual" });
    expect(textFor("C_TIME")).toContain("18:00から");
    expect(textFor("C_TIME")).not.toContain("13:00");
    expect(textFor("D_DM")).toContain("18:00から");
    expect(textFor("D_DM")).not.toContain("13:00");

    postChannelMessageMock.mockClear();
    vi.setSystemTime(new Date("2026-06-25T00:30:00.000Z"));
    await runDailyNotify(config, { runId: "run_time_middle", trigger: "manual" });
    expect(textFor("C_TIME")).toContain("早退");
    expect(textFor("C_TIME")).not.toContain("18:00");
    expect(textFor("C_TIME")).not.toContain("13:00");

    postChannelMessageMock.mockClear();
    vi.setSystemTime(new Date("2026-06-26T00:30:00.000Z"));
    await runDailyNotify(config, { runId: "run_time_end", trigger: "manual" });
    expect(textFor("C_TIME")).toContain("13:00まで");
    expect(textFor("C_TIME")).not.toContain("18:00");
  });

  it("syncs @pasr_users only on business-day scheduled runs with active members after ops report", async () => {
    const kv = createMockKv();
    const config = createTestConfig(kv, {
      pasrUsersUsergroupId: "S_GROUP",
      opsChannelId: "C_OPS"
    });
    await upsertMemberMaster(config, {
      targetUser: "U_ACTIVE_1",
      active: true,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await upsertMemberMaster(config, {
      targetUser: "U_INACTIVE",
      active: false,
      defaultNotifyChannels: [],
      defaultNotifyUsers: [],
      defaultRegistrationNotify: "none"
    });
    await createAbsence(config, {
      targetUser: "U_FROM_ABSENCE",
      startDate: "2026-06-24",
      endDate: "2026-06-24",
      notifyChannels: ["C1"],
      notifyUsers: [],
      absenceType: "absence"
    });

    await runDailyNotify(config, { runId: "run_manual_sync", trigger: "manual" });
    expect(syncPasrUsersUsergroupMock).not.toHaveBeenCalled();

    postChannelMessageMock.mockClear();
    await runDailyNotify(config, { runId: "run_scheduled_sync", trigger: "scheduled" });
    expect(syncPasrUsersUsergroupMock).toHaveBeenCalledOnce();
    expect(syncPasrUsersUsergroupMock).toHaveBeenCalledWith(
      config,
      ["U_ACTIVE_1", "U_FROM_ABSENCE"],
      { runId: "run_scheduled_sync" }
    );
    const opsCallOrder = postChannelMessageMock.mock.invocationCallOrder.at(-1) ?? 0;
    const syncCallOrder = syncPasrUsersUsergroupMock.mock.invocationCallOrder[0] ?? 0;
    expect(syncCallOrder).toBeGreaterThan(opsCallOrder);

    syncPasrUsersUsergroupMock.mockClear();
    const skipSpy = vi.spyOn(jpHolidays, "getScheduledSkipReason");
    for (const reason of ["weekend", "holiday", "data_stale"] as const) {
      skipSpy.mockReturnValueOnce(reason);
      await runDailyNotify(config, { runId: `run_${reason}_sync`, trigger: "scheduled" });
      expect(syncPasrUsersUsergroupMock).not.toHaveBeenCalled();
    }
    skipSpy.mockRestore();
  });
});
