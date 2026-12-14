import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { createAbsence } from "../db/absence-repository";
import { createMockKv, createTestConfig } from "../test/mock-kv";

const { openDirectMessageMock, postChannelMessageMock, updateModalMock } = vi.hoisted(() => ({
  openDirectMessageMock: vi.fn(async () => "D_DM"),
  postChannelMessageMock: vi.fn(async () => ({ ts: "123.456" })),
  updateModalMock: vi.fn(
    async (_config: unknown, _viewId: string, _view: Record<string, unknown>, _hash?: string) => ({
      view: { id: "V1" }
    })
  )
}));

vi.mock("./api", async () => {
  const actual = await vi.importActual<typeof import("./api")>("./api");
  return {
    ...actual,
    slackApi: {
      ...actual.slackApi,
      openDirectMessage: openDirectMessageMock,
      postChannelMessage: postChannelMessageMock,
      openModal: vi.fn(async () => ({ view: { id: "V1" } })),
      updateModal: updateModalMock
    }
  };
});

const { listActiveUsergroupsMock, listUsergroupMembersMock } = vi.hoisted(() => ({
  listActiveUsergroupsMock: vi.fn(
    async (): Promise<
      { ok: true; usergroups: Array<{ id: string; handle: string; name: string }> } | { ok: false }
    > => ({
      ok: true,
      usergroups: [{ id: "SGROUP1", handle: "dev-team", name: "Dev Team" }]
    })
  ),
  listUsergroupMembersMock: vi.fn(async () => ["U1", "U2"])
}));

vi.mock("./usergroup", async () => {
  const actual = await vi.importActual<typeof import("./usergroup")>("./usergroup");
  return {
    ...actual,
    listActiveUsergroups: listActiveUsergroupsMock,
    listUsergroupMembers: listUsergroupMembersMock
  };
});

const { deliverAdminEphemeralReplyMock } = vi.hoisted(() => ({
  deliverAdminEphemeralReplyMock: vi.fn(async () => undefined)
}));

vi.mock("./admin-format", async () => {
  const actual = await vi.importActual<typeof import("./admin-format")>("./admin-format");
  return {
    ...actual,
    deliverAdminEphemeralReply: deliverAdminEphemeralReplyMock
  };
});

import * as messageTextSplit from "./message-text-split";
import {
  ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
  buildAbsenceCalendarDmDelivery,
  buildAbsenceCalendarModalView,
  buildCalendarDmAckMessage,
  CALENDAR_DM_MAX_THREAD_MESSAGES,
  CALENDAR_DM_TEXT_MAX,
  CALENDAR_TARGET_TYPE_ACTION_ID,
  CALENDAR_USERGROUP_QUERY_ACTION_ID,
  CALENDAR_USERGROUP_SELECT_ACTION_ID,
  CHANNEL_BLOCK_ID,
  deliverAbsenceCalendarToDm,
  END_BLOCK_ID,
  filterUsergroupsByQuery,
  handleAbsenceCalendarInteraction,
  START_BLOCK_ID,
  TARGET_TYPE_BLOCK_ID,
  USERGROUP_BLOCK_ID,
  USERGROUP_QUERY_BLOCK_ID
} from "./absence-calendar";

describe("buildAbsenceCalendarDmDelivery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-05T00:30:00+09:00"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns parent-only message for empty results", async () => {
    const config = createTestConfig(createMockKv());
    const delivery = await buildAbsenceCalendarDmDelivery(config, {
      channelId: "CNOTIFY",
      from: "2026-08-05",
      to: "2026-08-31",
      todayJst: "2026-08-05"
    });
    expect(delivery).toEqual({
      parentText: "<#CNOTIFY> の不在カレンダー (2026-08-05 〜 2026-08-31 JST): 0件\n（該当なし）",
      threadTexts: [],
      totalCount: 0,
      truncated: false
    });
  });

  it("builds parent and thread texts grouped by day", async () => {
    const config = createTestConfig(createMockKv());
    await createAbsence(config, {
      itemId: "A1",
      targetUser: "U1",
      startDate: "2026-08-10",
      endDate: "2026-08-10",
      notifyChannels: ["CNOTIFY"],
      notifyUsers: [],
      note: "通院"
    });
    await createAbsence(config, {
      itemId: "A2",
      targetUser: "U2",
      startDate: "2026-08-11",
      endDate: "2026-08-11",
      notifyChannels: ["CNOTIFY"],
      notifyUsers: []
    });

    const delivery = await buildAbsenceCalendarDmDelivery(config, {
      channelId: "CNOTIFY",
      from: "2026-08-05",
      to: "2026-08-31",
      todayJst: "2026-08-05"
    });
    expect(typeof delivery).not.toBe("string");
    if (typeof delivery === "string") return;
    expect(delivery.parentText).toContain("2件 / 2日");
    expect(delivery.truncated).toBe(false);
    expect(delivery.threadTexts).toHaveLength(1);
    expect(delivery.threadTexts[0]).toContain("*2026-08-10 (月)*");
    expect(delivery.threadTexts[0]).toContain("<@U1> 通院");
    expect(delivery.threadTexts[0]).toContain("*2026-08-11 (火)*");
  });

  it("truncates thread messages when exceeding max count", async () => {
    const splitSpy = vi
      .spyOn(messageTextSplit, "splitLinesByTextMax")
      .mockReturnValue(Array.from({ length: CALENDAR_DM_MAX_THREAD_MESSAGES + 5 }, (_, index) => `part-${index}`));
    const config = createTestConfig(createMockKv());
    await createAbsence(config, {
      itemId: "A1",
      targetUser: "U1",
      startDate: "2026-08-10",
      endDate: "2026-08-10",
      notifyChannels: ["CNOTIFY"],
      notifyUsers: []
    });

    const delivery = await buildAbsenceCalendarDmDelivery(config, {
      channelId: "CNOTIFY",
      from: "2026-08-05",
      to: "2026-08-31",
      todayJst: "2026-08-05"
    });
    splitSpy.mockRestore();
    expect(typeof delivery).not.toBe("string");
    if (typeof delivery === "string") return;
    expect(delivery.threadTexts).toHaveLength(CALENDAR_DM_MAX_THREAD_MESSAGES);
    expect(delivery.truncated).toBe(true);
    expect(delivery.threadTexts.at(-1)).toContain("以降は表示を省略しました");
    for (const threadText of delivery.threadTexts) {
      expect(threadText.length).toBeLessThanOrEqual(CALENDAR_DM_TEXT_MAX);
    }
  });

  it("keeps labeled thread texts within max length", async () => {
    const config = createTestConfig(createMockKv());
    const longNote = "x".repeat(11_900);
    await createAbsence(config, {
      itemId: "A1",
      targetUser: "U1",
      startDate: "2026-08-10",
      endDate: "2026-08-10",
      notifyChannels: ["CNOTIFY"],
      notifyUsers: [],
      note: longNote
    });
    await createAbsence(config, {
      itemId: "A2",
      targetUser: "U2",
      startDate: "2026-08-11",
      endDate: "2026-08-11",
      notifyChannels: ["CNOTIFY"],
      notifyUsers: [],
      note: longNote
    });

    const delivery = await buildAbsenceCalendarDmDelivery(config, {
      channelId: "CNOTIFY",
      from: "2026-08-05",
      to: "2026-08-31",
      todayJst: "2026-08-05"
    });
    expect(typeof delivery).not.toBe("string");
    if (typeof delivery === "string") return;
    expect(delivery.threadTexts.length).toBeGreaterThan(1);
    for (const threadText of delivery.threadTexts) {
      expect(threadText.length).toBeLessThanOrEqual(CALENDAR_DM_TEXT_MAX);
    }
  });
});

describe("deliverAbsenceCalendarToDm", () => {
  beforeEach(() => {
    openDirectMessageMock.mockClear();
    postChannelMessageMock.mockClear();
  });

  it("posts parent and thread replies with thread_ts", async () => {
    const config = createTestConfig(createMockKv());
    const result = await deliverAbsenceCalendarToDm(config, {
      userId: "U1",
      parentText: "parent",
      threadTexts: ["thread-1", "thread-2"],
      truncated: false
    });
    expect(openDirectMessageMock).toHaveBeenCalledWith(config, "U1");
    expect(postChannelMessageMock).toHaveBeenNthCalledWith(1, config, "D_DM", "parent");
    expect(postChannelMessageMock).toHaveBeenNthCalledWith(
      2,
      config,
      "D_DM",
      "thread-1",
      undefined,
      "123.456"
    );
    expect(postChannelMessageMock).toHaveBeenNthCalledWith(
      3,
      config,
      "D_DM",
      "thread-2",
      undefined,
      "123.456"
    );
    expect(result).toEqual({
      parentOk: true,
      threadSent: 2,
      threadFailed: 0,
      truncated: false,
      emptyResult: false
    });
  });

  it("continues after a thread post failure", async () => {
    postChannelMessageMock
      .mockResolvedValueOnce({ ts: "123.456" })
      .mockRejectedValueOnce(new Error("invalid_blocks"))
      .mockResolvedValueOnce({ ts: "123.457" });
    const config = createTestConfig(createMockKv());
    const result = await deliverAbsenceCalendarToDm(config, {
      userId: "U1",
      parentText: "parent",
      threadTexts: ["thread-1", "thread-2"],
      truncated: false
    });
    expect(result.parentOk).toBe(true);
    expect(result.threadSent).toBe(1);
    expect(result.threadFailed).toBe(1);
  });
});

describe("buildCalendarDmAckMessage", () => {
  it("returns result-specific ack text", () => {
    expect(
      buildCalendarDmAckMessage({
        parentOk: false,
        threadSent: 0,
        threadFailed: 0,
        truncated: false,
        emptyResult: false
      })
    ).toContain("失敗");
    expect(
      buildCalendarDmAckMessage({
        parentOk: true,
        threadSent: 0,
        threadFailed: 0,
        truncated: false,
        emptyResult: true
      })
    ).toContain("該当なし");
    expect(
      buildCalendarDmAckMessage({
        parentOk: true,
        threadSent: 2,
        threadFailed: 1,
        truncated: false,
        emptyResult: false
      })
    ).toContain("一部の表示に失敗");
    expect(
      buildCalendarDmAckMessage({
        parentOk: true,
        threadSent: 40,
        threadFailed: 0,
        truncated: true,
        emptyResult: false
      })
    ).toContain("省略あり");
  });
});

describe("buildAbsenceCalendarModalView", () => {
  it("stores user and response url in metadata", () => {
    const view = buildAbsenceCalendarModalView({
      userId: "U1",
      responseUrl: "https://hooks.slack.com/commands/1/2/3",
      todayJst: "2026-08-05",
      initialChannelId: "CNOTIFY"
    });
    expect(view.private_metadata).toBe(
      JSON.stringify({
        userId: "U1",
        responseUrl: "https://hooks.slack.com/commands/1/2/3",
        targetType: "channel",
        initialChannelId: "CNOTIFY"
      })
    );
    const blocks = view.blocks as Array<Record<string, unknown>>;
    const contextText = (blocks[0]?.elements as Array<Record<string, unknown>> | undefined)?.[0]?.text;
    expect(contextText).toContain("DM");
  });
});

describe("handleAbsenceCalendarInteraction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-05T00:30:00+09:00"));
    openDirectMessageMock.mockClear();
    postChannelMessageMock.mockClear();
    deliverAdminEphemeralReplyMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers DM calendar and ack ephemeral on submission", async () => {
    const config = createTestConfig(createMockKv());
    await createAbsence(config, {
      itemId: "A1",
      targetUser: "U1",
      startDate: "2026-08-10",
      endDate: "2026-08-10",
      notifyChannels: ["CNOTIFY"],
      notifyUsers: []
    });

    const result = await handleAbsenceCalendarInteraction(config, {
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({
          userId: "U1",
          responseUrl: "https://hooks.slack.com/commands/1/2/3"
        }),
        state: {
          values: {
            [START_BLOCK_ID]: { start_date: { selected_date: "2026-08-05" } },
            [END_BLOCK_ID]: { end_date: { selected_date: "2026-08-31" } },
            [CHANNEL_BLOCK_ID]: { notify_channel_select: { selected_conversation: "CNOTIFY" } }
          }
        }
      }
    });

    expect(result.ok).toBe(true);
    await result.followUp?.();
    expect(openDirectMessageMock).toHaveBeenCalled();
    expect(postChannelMessageMock).toHaveBeenCalled();
    expect(deliverAdminEphemeralReplyMock).toHaveBeenCalledWith(
      config,
      {
        userId: "U1",
        responseUrl: "https://hooks.slack.com/commands/1/2/3"
      },
      "Bot DM に不在カレンダーを送りました。"
    );
  });

  it("updates modal with usergroups when switching target type to usergroup", async () => {
    updateModalMock.mockClear();
    listActiveUsergroupsMock.mockClear();
    const config = createTestConfig(createMockKv());

    const result = await handleAbsenceCalendarInteraction(config, {
      type: "block_actions",
      user: { id: "U1" },
      actions: [
        {
          action_id: CALENDAR_TARGET_TYPE_ACTION_ID,
          selected_option: { value: "usergroup" }
        }
      ],
      view: {
        id: "V1",
        hash: "12345.abcde",
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({
          userId: "U1",
          responseUrl: "https://hooks.slack.com/commands/1/2/3",
          targetType: "channel",
          initialChannelId: "CNOTIFY"
        }),
        state: {
          values: {
            [START_BLOCK_ID]: { start_date: { selected_date: "2026-08-06" } },
            [END_BLOCK_ID]: { end_date: { selected_date: "2026-08-20" } }
          }
        }
      }
    });

    expect(result.ok).toBe(true);
    await result.followUp?.();
    expect(listActiveUsergroupsMock).toHaveBeenCalledWith(config);
    expect(updateModalMock).toHaveBeenCalledTimes(1);
    expect(updateModalMock.mock.calls[0]?.[3]).toBe("12345.abcde");
    const updatedView = updateModalMock.mock.calls[0]?.[2] as { blocks: Array<{ block_id?: string }> };
    expect(updatedView.blocks.some((b) => b.block_id === USERGROUP_BLOCK_ID)).toBe(true);
  });

  it("delivers usergroup calendar including DM-only absences and excluding non-members", async () => {
    const config = createTestConfig(createMockKv());
    listUsergroupMembersMock.mockResolvedValueOnce(["U1", "U2"]);
    await createAbsence(config, {
      itemId: "A1",
      targetUser: "U1",
      startDate: "2026-08-10",
      endDate: "2026-08-10",
      notifyChannels: [],
      notifyUsers: ["U9"]
    });
    await createAbsence(config, {
      itemId: "A2",
      targetUser: "U3",
      startDate: "2026-08-10",
      endDate: "2026-08-10",
      notifyChannels: ["CNOTIFY"],
      notifyUsers: []
    });

    const result = await handleAbsenceCalendarInteraction(config, {
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({
          userId: "U1",
          responseUrl: "https://hooks.slack.com/commands/1/2/3",
          targetType: "usergroup"
        }),
        state: {
          values: {
            [TARGET_TYPE_BLOCK_ID]: {
              [CALENDAR_TARGET_TYPE_ACTION_ID]: { selected_option: { value: "usergroup" } }
            },
            [START_BLOCK_ID]: { start_date: { selected_date: "2026-08-05" } },
            [END_BLOCK_ID]: { end_date: { selected_date: "2026-08-31" } },
            [USERGROUP_BLOCK_ID]: {
              [CALENDAR_USERGROUP_SELECT_ACTION_ID]: { selected_option: { value: "SGROUP1" } }
            }
          }
        }
      }
    });

    expect(result.ok).toBe(true);
    await result.followUp?.();
    expect(postChannelMessageMock).toHaveBeenCalledWith(
      config,
      "D_DM",
      expect.stringContaining("<!subteam^SGROUP1> の不在カレンダー (2026-08-05 〜 2026-08-31 JST): 1件 / 1日")
    );
    expect(postChannelMessageMock).toHaveBeenCalledWith(
      config,
      "D_DM",
      expect.stringContaining("<@U1>"),
      undefined,
      "123.456"
    );
  });

  it("shows error section when usergroups fetch fails during modal switch", async () => {
    updateModalMock.mockClear();
    listActiveUsergroupsMock.mockResolvedValueOnce({ ok: false });
    const config = createTestConfig(createMockKv());

    const result = await handleAbsenceCalendarInteraction(config, {
      type: "block_actions",
      user: { id: "U1" },
      actions: [
        {
          action_id: CALENDAR_TARGET_TYPE_ACTION_ID,
          selected_option: { value: "usergroup" }
        }
      ],
      view: {
        id: "V1",
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({
          userId: "U1",
          responseUrl: "https://hooks.slack.com/commands/1/2/3"
        }),
        state: { values: {} }
      }
    });

    await result.followUp?.();
    const updatedView = updateModalMock.mock.calls[0]?.[2] as {
      blocks: Array<{ type?: string; text?: { text?: string } }>;
    };
    expect(
      updatedView.blocks.some((b) =>
        b.text?.text?.includes("ユーザグループ一覧の取得に失敗しました")
      )
    ).toBe(true);
  });

  it("ignores block_actions from a different modal callback_id", async () => {
    updateModalMock.mockClear();
    const config = createTestConfig(createMockKv());

    const result = await handleAbsenceCalendarInteraction(config, {
      type: "block_actions",
      user: { id: "U1" },
      actions: [
        {
          action_id: CALENDAR_TARGET_TYPE_ACTION_ID,
          selected_option: { value: "usergroup" }
        }
      ],
      view: {
        id: "V1",
        callback_id: "other_modal",
        private_metadata: JSON.stringify({ userId: "U1", responseUrl: "" }),
        state: { values: {} }
      }
    });

    expect(result.followUp).toBeUndefined();
    expect(updateModalMock).not.toHaveBeenCalled();
  });

  it("returns validation error when usergroup is not selected", async () => {
    const config = createTestConfig(createMockKv());

    const missingSelection = await handleAbsenceCalendarInteraction(config, {
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({ userId: "U1", responseUrl: "", targetType: "usergroup" }),
        state: {
          values: {
            [TARGET_TYPE_BLOCK_ID]: {
              [CALENDAR_TARGET_TYPE_ACTION_ID]: { selected_option: { value: "usergroup" } }
            },
            [START_BLOCK_ID]: { start_date: { selected_date: "2026-08-05" } },
            [END_BLOCK_ID]: { end_date: { selected_date: "2026-08-10" } },
            [USERGROUP_BLOCK_ID]: {
              [CALENDAR_USERGROUP_SELECT_ACTION_ID]: {}
            }
          }
        }
      }
    });
    expect(missingSelection).toEqual({
      ok: false,
      error: "ユーザグループを選択してください。",
      errorBlockId: USERGROUP_BLOCK_ID
    });

    const missingBlock = await handleAbsenceCalendarInteraction(config, {
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({ userId: "U1", responseUrl: "", targetType: "usergroup" }),
        state: {
          values: {
            [TARGET_TYPE_BLOCK_ID]: {
              [CALENDAR_TARGET_TYPE_ACTION_ID]: { selected_option: { value: "usergroup" } }
            },
            [START_BLOCK_ID]: { start_date: { selected_date: "2026-08-05" } },
            [END_BLOCK_ID]: { end_date: { selected_date: "2026-08-10" } }
          }
        }
      }
    });
    expect(missingBlock.ok).toBe(false);
    expect(missingBlock.errorBlockId).toBe(TARGET_TYPE_BLOCK_ID);

    const missingChannelBlock = await handleAbsenceCalendarInteraction(config, {
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({ userId: "U1", responseUrl: "", targetType: "usergroup" }),
        state: {
          values: {
            [TARGET_TYPE_BLOCK_ID]: {
              [CALENDAR_TARGET_TYPE_ACTION_ID]: { selected_option: { value: "channel" } }
            },
            [START_BLOCK_ID]: { start_date: { selected_date: "2026-08-05" } },
            [END_BLOCK_ID]: { end_date: { selected_date: "2026-08-10" } }
          }
        }
      }
    });
    expect(missingChannelBlock.ok).toBe(false);
    expect(missingChannelBlock.errorBlockId).toBe(TARGET_TYPE_BLOCK_ID);
  });

  it("returns error string when usergroup member lookup fails and empty result when group has no members", async () => {
    const config = createTestConfig(createMockKv());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    listUsergroupMembersMock.mockRejectedValueOnce(new Error("slack down"));
    const failed = await buildAbsenceCalendarDmDelivery(config, {
      targetType: "usergroup",
      usergroupId: "SGROUP1",
      from: "2026-08-05",
      to: "2026-08-10",
      todayJst: "2026-08-05"
    });
    expect(failed).toBe("ユーザグループのメンバー取得に失敗しました。");
    expect(warnSpy).toHaveBeenCalledOnce();
    warnSpy.mockRestore();

    listUsergroupMembersMock.mockResolvedValueOnce([]);
    const empty = await buildAbsenceCalendarDmDelivery(config, {
      targetType: "usergroup",
      usergroupId: "SGROUP1",
      from: "2026-08-05",
      to: "2026-08-10",
      todayJst: "2026-08-05"
    });
    expect(typeof empty).toBe("object");
    if (typeof empty !== "string") {
      expect(empty.totalCount).toBe(0);
      expect(empty.parentText).toContain("<!subteam^SGROUP1>");
    }
  });

  it("truncates long usergroup option labels to 75 chars and caps options at 100 with notice", () => {
    const groups = Array.from({ length: 105 }, (_, i) => ({
      id: `S${i}`,
      handle: `team-${i}`,
      name: "あ".repeat(80)
    }));
    const view = buildAbsenceCalendarModalView({
      userId: "U1",
      responseUrl: "",
      todayJst: "2026-08-05",
      targetType: "usergroup",
      usergroups: groups
    });
    const blocks = view.blocks as Array<Record<string, unknown>>;
    const selectBlock = blocks.find((b) => b.block_id === USERGROUP_BLOCK_ID) as {
      element: { options: Array<{ text: { text: string } }> };
    };
    expect(selectBlock.element.options).toHaveLength(100);
    expect(selectBlock.element.options[0]?.text.text.length).toBeLessThanOrEqual(75);
    expect(selectBlock.element.options[0]?.text.text.endsWith("…")).toBe(true);
    expect(
      blocks.some(
        (b) =>
          b.type === "context" &&
          Array.isArray(b.elements) &&
          String((b.elements[0] as { text?: string })?.text ?? "").includes("該当 105 件のうち先頭 100 件")
      )
    ).toBe(true);
  });

  it("filters usergroups beyond 100 via search query action and matches handle/name case-insensitively", async () => {
    const groups = Array.from({ length: 120 }, (_, i) => ({
      id: `S${i}`,
      handle: i === 115 ? "mobile-ios" : `team-${i}`,
      name: i === 115 ? "Mobile iOS Engineers" : `Team ${i}`
    }));

    expect(filterUsergroupsByQuery(groups, "@MOBILE")).toEqual([
      { id: "S115", handle: "mobile-ios", name: "Mobile iOS Engineers" }
    ]);
    expect(filterUsergroupsByQuery(groups, "engineers")).toEqual([
      { id: "S115", handle: "mobile-ios", name: "Mobile iOS Engineers" }
    ]);

    updateModalMock.mockClear();
    listActiveUsergroupsMock.mockResolvedValueOnce({ ok: true, usergroups: groups });
    const config = createTestConfig(createMockKv());

    const result = await handleAbsenceCalendarInteraction(config, {
      type: "block_actions",
      user: { id: "U1" },
      actions: [
        {
          action_id: CALENDAR_USERGROUP_QUERY_ACTION_ID,
          value: "mobile"
        }
      ],
      view: {
        id: "V1",
        callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({
          userId: "U1",
          responseUrl: "https://hooks.slack.com/commands/1/2/3",
          targetType: "usergroup"
        }),
        state: {
          values: {
            [USERGROUP_QUERY_BLOCK_ID]: {
              [CALENDAR_USERGROUP_QUERY_ACTION_ID]: { value: "mobile" }
            }
          }
        }
      }
    });

    await result.followUp?.();
    const updatedView = updateModalMock.mock.calls[0]?.[2] as {
      blocks: Array<{
        block_id?: string;
        element?: { options?: Array<{ value: string }> };
      }>;
    };
    const selectBlock = updatedView.blocks.find((b) => b.block_id === USERGROUP_BLOCK_ID);
    expect(selectBlock?.element?.options?.map((o) => o.value)).toEqual(["S115"]);
  });

  it("shows truncated plain_text no-match message when usergroup search yields zero results", () => {
    const longQuery = "*".repeat(150);
    const view = buildAbsenceCalendarModalView({
      userId: "U1",
      responseUrl: "",
      todayJst: "2026-08-05",
      targetType: "usergroup",
      usergroups: [{ id: "S1", handle: "dev", name: "Dev" }],
      usergroupQuery: longQuery
    });
    const blocks = view.blocks as Array<{
      type?: string;
      block_id?: string;
      text?: { type?: string; text?: string };
      element?: { max_length?: number; initial_value?: string };
    }>;
    const queryBlock = blocks.find((b) => b.block_id === USERGROUP_QUERY_BLOCK_ID);
    expect(queryBlock?.element?.max_length).toBe(100);
    expect(queryBlock?.element?.initial_value?.length).toBe(100);
    expect(blocks.some((b) => b.block_id === USERGROUP_BLOCK_ID)).toBe(false);
    const noMatchSection = blocks.find((b) => b.type === "section");
    expect(noMatchSection?.text?.type).toBe("plain_text");
    expect(noMatchSection?.text?.text).toContain("…");
    expect(noMatchSection?.text?.text?.length).toBeLessThan(150);
  });
});
