import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockKv, createTestConfig } from "../test/mock-kv";

const { slackApiFormPostMock, SlackApiError } = vi.hoisted(() => {
  class SlackApiError extends Error {
    readonly method: string;
    readonly slackError: string;

    constructor(method: string, slackError: string) {
      super(`Slack API error (${method}): ${slackError}`);
      this.method = method;
      this.slackError = slackError;
    }
  }

  return {
    slackApiFormPostMock: vi.fn(),
    SlackApiError
  };
});

vi.mock("./client", () => ({
  SlackApiError,
  slackApiFormPost: slackApiFormPostMock
}));

import {
  addUserToPasrUsergroup,
  listActiveUsergroups,
  listUsergroupMembers,
  syncPasrUsersUsergroup
} from "./usergroup";

describe("addUserToPasrUsergroup", () => {
  beforeEach(() => {
    slackApiFormPostMock.mockReset();
  });

  it("skips API calls when usergroup id is unset or userId is blank", async () => {
    await addUserToPasrUsergroup(createTestConfig(createMockKv()), "U_NEW");
    await addUserToPasrUsergroup(
      createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" }),
      "   "
    );
    expect(slackApiFormPostMock).not.toHaveBeenCalled();
  });

  it("does not update when user is already in the group", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    slackApiFormPostMock.mockResolvedValueOnce({ users: ["U_EXISTING"] });

    await addUserToPasrUsergroup(config, "U_EXISTING");

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(1);
    expect(slackApiFormPostMock).toHaveBeenCalledWith(config, "usergroups.users.list", {
      usergroup: "S_GROUP"
    });
  });

  it("lists and updates with form-encoded comma-separated users for a new member", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockResolvedValueOnce({ ok: true });

    await addUserToPasrUsergroup(config, "U2");

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(2);
    expect(slackApiFormPostMock).toHaveBeenNthCalledWith(2, config, "usergroups.users.update", {
      usergroup: "S_GROUP",
      users: "U1,U2"
    });
  });

  it("warns and does not throw when list fails", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock.mockRejectedValueOnce(new SlackApiError("usergroups.users.list", "missing_scope"));

    await expect(addUserToPasrUsergroup(config, "U2")).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledOnce();
    const logged = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as { event: string; slack_error: string };
    expect(logged.event).toBe("pasr_usergroup_add_failed");
    expect(logged.slack_error).toBe("missing_scope");
    warnSpy.mockRestore();
  });

  it("retries update after list merge when first update fails", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "user_not_found"))
      .mockResolvedValueOnce({ users: ["U1", "U3"] })
      .mockResolvedValueOnce({ ok: true });

    await addUserToPasrUsergroup(config, "U2");

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(4);
    expect(slackApiFormPostMock).toHaveBeenNthCalledWith(4, config, "usergroups.users.update", {
      usergroup: "S_GROUP",
      users: "U1,U3,U2"
    });
  });
  it("does not retry add on non-retryable Slack errors", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "missing_scope"));

    await expect(addUserToPasrUsergroup(config, "U2")).resolves.toBeUndefined();

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledOnce();
    const logged = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as {
      event: string;
      slack_error: string;
      retried: boolean;
    };
    expect(logged.event).toBe("pasr_usergroup_add_failed");
    expect(logged.slack_error).toBe("missing_scope");
    expect(logged.retried).toBe(false);
    warnSpy.mockRestore();
  });
});

describe("syncPasrUsersUsergroup", () => {
  beforeEach(() => {
    slackApiFormPostMock.mockReset();
  });

  it("skips when usergroup id is unset or active users are empty", async () => {
    await syncPasrUsersUsergroup(createTestConfig(createMockKv()), ["U1"]);
    await syncPasrUsersUsergroup(createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" }), []);
    expect(slackApiFormPostMock).not.toHaveBeenCalled();
  });

  it("does not update when all active users are already in the group", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    slackApiFormPostMock.mockResolvedValueOnce({ users: ["U_MANUAL", "U1", "U2"] });

    await syncPasrUsersUsergroup(config, ["U1", "U2"]);

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(1);
    expect(slackApiFormPostMock).toHaveBeenCalledWith(config, "usergroups.users.list", {
      usergroup: "S_GROUP"
    });
  });

  it("merges missing active users while preserving existing members and logs run_id", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U_MANUAL", "U1"] })
      .mockResolvedValueOnce({ ok: true });

    await syncPasrUsersUsergroup(config, ["U1", "U2", "U3", "U2"], { runId: "run_123" });

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(2);
    expect(slackApiFormPostMock).toHaveBeenNthCalledWith(2, config, "usergroups.users.update", {
      usergroup: "S_GROUP",
      users: "U_MANUAL,U1,U2,U3"
    });
    expect(logSpy).toHaveBeenCalledOnce();
    const logged = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      event: string;
      run_id: string;
      added_count: number;
      total_count: number;
    };
    expect(logged.event).toBe("pasr_usergroup_synced");
    expect(logged.run_id).toBe("run_123");
    expect(logged.added_count).toBe(2);
    expect(logged.total_count).toBe(4);
    logSpy.mockRestore();
  });

  it("isolates invalid users by falling back to per-user updates", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "invalid_users"))
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "invalid_users"))
      .mockResolvedValueOnce({ ok: true });

    await expect(
      syncPasrUsersUsergroup(config, ["U1", "U2", "U_DEACTIVATED", "U3"], { runId: "run_iso" })
    ).resolves.toBeUndefined();

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(6);
    expect(slackApiFormPostMock).toHaveBeenNthCalledWith(4, config, "usergroups.users.update", {
      usergroup: "S_GROUP",
      users: "U1,U2"
    });
    expect(slackApiFormPostMock).toHaveBeenNthCalledWith(5, config, "usergroups.users.update", {
      usergroup: "S_GROUP",
      users: "U1,U2,U_DEACTIVATED"
    });
    expect(slackApiFormPostMock).toHaveBeenNthCalledWith(6, config, "usergroups.users.update", {
      usergroup: "S_GROUP",
      users: "U1,U2,U3"
    });

    expect(warnSpy).toHaveBeenCalledOnce();
    const warned = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as {
      event: string;
      run_id: string;
      user_id: string;
      slack_error: string;
    };
    expect(warned.event).toBe("pasr_usergroup_sync_user_failed");
    expect(warned.run_id).toBe("run_iso");
    expect(warned.user_id).toBe("U_DEACTIVATED");
    expect(warned.slack_error).toBe("invalid_users");

    expect(logSpy).toHaveBeenCalledOnce();
    const synced = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      event: string;
      run_id: string;
      added_count: number;
      failed_count: number;
      total_count: number;
    };
    expect(synced.event).toBe("pasr_usergroup_synced");
    expect(synced.run_id).toBe("run_iso");
    expect(synced.added_count).toBe(2);
    expect(synced.failed_count).toBe(1);
    expect(synced.total_count).toBe(3);

    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("does not retry on non-retryable Slack errors", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "missing_scope"));

    await expect(
      syncPasrUsersUsergroup(config, ["U1", "U2"], { runId: "run_scope" })
    ).resolves.toBeUndefined();

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledOnce();
    const logged = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as {
      event: string;
      run_id: string;
      slack_error: string;
      retried: boolean;
    };
    expect(logged.event).toBe("pasr_usergroup_sync_failed");
    expect(logged.run_id).toBe("run_scope");
    expect(logged.slack_error).toBe("missing_scope");
    expect(logged.retried).toBe(false);
    warnSpy.mockRestore();
  });

  it("retries once and warns without throwing if transient sync keeps failing", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "internal_error"))
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "internal_error"));

    await expect(syncPasrUsersUsergroup(config, ["U1", "U2"])).resolves.toBeUndefined();

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(4);
    expect(warnSpy).toHaveBeenCalledOnce();
    const logged = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as {
      event: string;
      slack_error: string;
      retried: boolean;
    };
    expect(logged.event).toBe("pasr_usergroup_sync_failed");
    expect(logged.slack_error).toBe("internal_error");
    expect(logged.retried).toBe(true);
    warnSpy.mockRestore();
  });

  it("logs partial progress when per-user fallback aborts on a non-user error", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "invalid_users"))
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("Slack API HTTP error (usergroups.users.update): 429"));

    await expect(
      syncPasrUsersUsergroup(config, ["U1", "U2", "U3"], { runId: "run_partial" })
    ).resolves.toBeUndefined();

    expect(logSpy).toHaveBeenCalledOnce();
    const synced = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      event: string;
      run_id: string;
      added_count: number;
      total_count: number;
    };
    expect(synced.event).toBe("pasr_usergroup_synced");
    expect(synced.run_id).toBe("run_partial");
    expect(synced.added_count).toBe(1);
    expect(synced.total_count).toBe(2);

    expect(warnSpy).toHaveBeenCalledOnce();
    const failed = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as {
      event: string;
      run_id: string;
      message: string;
    };
    expect(failed.event).toBe("pasr_usergroup_sync_failed");
    expect(failed.run_id).toBe("run_partial");
    expect(failed.message).toContain("429");

    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("logs zero-added summary when all fallback users fail as invalid", async () => {
    const config = createTestConfig(createMockKv(), { pasrUsersUsergroupId: "S_GROUP" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "invalid_users"))
      .mockResolvedValueOnce({ users: ["U1"] })
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "invalid_users"))
      .mockRejectedValueOnce(new SlackApiError("usergroups.users.update", "user_not_found"));

    await expect(
      syncPasrUsersUsergroup(config, ["U1", "U_BAD_1", "U_BAD_2"], { runId: "run_all_bad" })
    ).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledOnce();
    const synced = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      event: string;
      added_count: number;
      failed_count: number;
      total_count: number;
    };
    expect(synced.event).toBe("pasr_usergroup_synced");
    expect(synced.added_count).toBe(0);
    expect(synced.failed_count).toBe(2);
    expect(synced.total_count).toBe(1);

    logSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

describe("listActiveUsergroups", () => {
  beforeEach(() => {
    slackApiFormPostMock.mockReset();
  });

  it("filters disabled/invalid groups, falls back name to handle, and sorts by handle", async () => {
    const config = createTestConfig(createMockKv());
    slackApiFormPostMock.mockResolvedValueOnce({
      usergroups: [
        { id: "S2", handle: "zeta", name: "  " },
        { id: "S3", handle: "deleted", name: "Deleted", date_delete: 1700000000 },
        { id: "S1", handle: "alpha", name: "Alpha Team", date_delete: 0 },
        { id: "", handle: "no-id", name: "No ID" }
      ]
    });

    const result = await listActiveUsergroups(config);

    expect(result).toEqual({
      ok: true,
      usergroups: [
        { id: "S1", handle: "alpha", name: "Alpha Team" },
        { id: "S2", handle: "zeta", name: "zeta" }
      ]
    });
  });

  it("returns ok:false and logs warning on API error", async () => {
    const config = createTestConfig(createMockKv());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    slackApiFormPostMock.mockRejectedValueOnce(new SlackApiError("usergroups.list", "missing_scope"));

    const result = await listActiveUsergroups(config);

    expect(result).toEqual({ ok: false });
    expect(warnSpy).toHaveBeenCalledOnce();
    const logged = JSON.parse(String(warnSpy.mock.calls[0]?.[0])) as { event: string; slack_error: string };
    expect(logged.event).toBe("pasr_usergroup_list_failed");
    expect(logged.slack_error).toBe("missing_scope");
    warnSpy.mockRestore();
  });

  it("reuses the cached list for the next call", async () => {
    const config = createTestConfig(createMockKv());
    slackApiFormPostMock.mockResolvedValue({
      usergroups: [{ id: "S1", handle: "alpha", name: "Alpha" }]
    });

    await listActiveUsergroups(config);
    await listActiveUsergroups(config);

    expect(slackApiFormPostMock).toHaveBeenCalledTimes(1);
  });
});

describe("listUsergroupMembers", () => {
  beforeEach(() => {
    slackApiFormPostMock.mockReset();
  });

  it("returns member ids or empty array", async () => {
    const config = createTestConfig(createMockKv());
    slackApiFormPostMock.mockResolvedValueOnce({ users: ["U1", "U2"] });
    await expect(listUsergroupMembers(config, "S1")).resolves.toEqual(["U1", "U2"]);

    slackApiFormPostMock.mockResolvedValueOnce({});
    await expect(listUsergroupMembers(config, "S2")).resolves.toEqual([]);
  });
});
