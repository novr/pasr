import type { AppConfig } from "../config";
import {
  listAbsencesOverlappingRangeForChannel,
  listAbsencesOverlappingRangeForUsers
} from "../db/absence-repository";
import { checkDbSchema } from "../db/schema-check";
import {
  flattenAbsenceCalendarDayGroups,
  flattenAbsenceCalendarUserGroups,
  groupAbsencesByJstDay,
  groupAbsencesByUser,
  type AbsenceCalendarGroupBy
} from "../domain/absence-calendar-view";
import {
  formatAbsenceRangeValidationError,
  isSlackChannelId,
  isSlackUsergroupId,
  validateAbsenceRange,
  type AbsenceRangeValidationError
} from "../domain/absence-range";
import { getJstDateParts } from "../domain/jst-date";
import { deliverAdminEphemeralReply } from "./admin-format";
import { splitLinesByTextMax } from "./message-text-split";
import { slackApi } from "./api";
import {
  listActiveUsergroups,
  listUsergroupMembers,
  type SlackUsergroupOption
} from "./usergroup";

export const ABSENCE_CALENDAR_MODAL_CALLBACK_ID = "pasr_absence_calendar";
export const CALENDAR_TARGET_TYPE_ACTION_ID = "calendar_target_type";
export const CALENDAR_GROUP_BY_ACTION_ID = "calendar_group_by";
export const CALENDAR_USERGROUP_SELECT_ACTION_ID = "calendar_usergroup_select";

export const CALENDAR_DM_TEXT_MAX = 12_000;
export const CALENDAR_DM_MAX_THREAD_MESSAGES = 40;
const CALENDAR_DM_TRUNCATION_NOTICE = "… 以降は表示を省略しました";
const CALENDAR_DM_PART_LABEL_FIT_PREFIX = "_999/999_\n";
const SLACK_SELECT_MAX_OPTIONS = 100;
const SLACK_OPTION_TEXT_MAX = 75;

export const TARGET_TYPE_BLOCK_ID = "target_type_block";
export const GROUP_BY_BLOCK_ID = "group_by_block";
export const START_BLOCK_ID = "start_block";
export const END_BLOCK_ID = "end_block";
export const CHANNEL_BLOCK_ID = "channel_block";
export const USERGROUP_BLOCK_ID = "usergroup_block";

export type CalendarTargetType = "channel" | "usergroup";

const absenceRangeErrorBlockId = (error: AbsenceRangeValidationError): string => {
  switch (error) {
    case "from_after_to":
    case "invalid_to":
    case "range_too_long":
      return END_BLOCK_ID;
    default:
      return START_BLOCK_ID;
  }
};

type AbsenceCalendarMetadata = {
  userId: string;
  responseUrl: string;
  targetType?: CalendarTargetType;
  initialChannelId?: string;
};

type SlackInteractionPayload = {
  type: string;
  trigger_id?: string;
  response_url?: string;
  user?: { id?: string };
  action_id?: string;
  value?: string;
  actions?: Array<{
    action_id?: string;
    value?: string;
    selected_option?: { value?: string };
  }>;
  view?: {
    id?: string;
    hash?: string;
    callback_id?: string;
    private_metadata?: string;
    state?: {
      values?: Record<string, Record<string, unknown>>;
    };
  };
};

export type SlackSelectOption = {
  text: { type: "plain_text"; text: string };
  value: string;
};

export type AbsenceCalendarInteractionResult = {
  ok: boolean;
  error?: string;
  errorBlockId?: string;
  followUp?: () => Promise<void>;
  options?: SlackSelectOption[];
};

export type AbsenceCalendarDmDelivery = {
  parentText: string;
  threadTexts: string[];
  totalCount: number;
  truncated: boolean;
};

export type AbsenceCalendarDmDeliveryResult = {
  parentOk: boolean;
  threadSent: number;
  threadFailed: number;
  truncated: boolean;
  emptyResult: boolean;
};

const parseDateValue = (value: unknown): string => {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const selected = record?.selected_date;
  return typeof selected === "string" ? selected : "";
};

const parseSelectedChannel = (value: unknown): string => {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const selected = record?.selected_conversation;
  return typeof selected === "string" ? selected : "";
};

const parseSelectedOptionValue = (value: unknown): string => {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const option =
    record?.selected_option && typeof record.selected_option === "object"
      ? (record.selected_option as Record<string, unknown>)
      : null;
  return typeof option?.value === "string" ? option.value : "";
};

const parseTargetType = (value: string | undefined): CalendarTargetType =>
  value === "usergroup" ? "usergroup" : "channel";

const parseGroupBy = (value: string | undefined): AbsenceCalendarGroupBy =>
  value === "user" ? "user" : "day";

const parseAbsenceCalendarMetadata = (raw: string): AbsenceCalendarMetadata | undefined => {
  try {
    const parsed = JSON.parse(raw) as Partial<AbsenceCalendarMetadata>;
    if (!parsed?.userId) return undefined;
    return {
      userId: parsed.userId,
      responseUrl: parsed.responseUrl ?? "",
      targetType: parsed.targetType === "usergroup" ? "usergroup" : "channel",
      initialChannelId:
        typeof parsed.initialChannelId === "string" ? parsed.initialChannelId : undefined
    };
  } catch {
    return undefined;
  }
};

const buildPartLabel = (index: number, total: number): string =>
  total <= 1 ? "" : `_${index + 1}/${total}_\n`;

const fitThreadTextForDelivery = (body: string, label: string, suffix = ""): string => {
  const budget = CALENDAR_DM_TEXT_MAX - label.length - suffix.length;
  if (body.length <= budget) {
    return `${label}${body}${suffix}`;
  }
  return `${label}${body.slice(0, Math.max(0, budget - 1))}…${suffix}`;
};

const buildCalendarThreadTexts = (lines: string[]): { threadTexts: string[]; truncated: boolean } => {
  const splitMax = CALENDAR_DM_TEXT_MAX - CALENDAR_DM_PART_LABEL_FIT_PREFIX.length;
  const chunks = splitLinesByTextMax(lines, splitMax);
  if (chunks.length <= CALENDAR_DM_MAX_THREAD_MESSAGES) {
    return {
      threadTexts: chunks.map((chunk, index) =>
        fitThreadTextForDelivery(chunk, buildPartLabel(index, chunks.length))
      ),
      truncated: false
    };
  }

  const limited = chunks.slice(0, CALENDAR_DM_MAX_THREAD_MESSAGES);
  const total = limited.length;
  return {
    threadTexts: limited.map((chunk, index) => {
      const label = buildPartLabel(index, total);
      const suffix = index === total - 1 ? `\n${CALENDAR_DM_TRUNCATION_NOTICE}` : "";
      return fitThreadTextForDelivery(chunk, label, suffix);
    }),
    truncated: true
  };
};

export type AbsenceCalendarDmDeliveryParams =
  | {
      targetType?: "channel";
      channelId: string;
      from: string;
      to: string;
      todayJst: string;
      groupBy?: AbsenceCalendarGroupBy;
    }
  | {
      targetType: "usergroup";
      usergroupId: string;
      from: string;
      to: string;
      todayJst: string;
      groupBy?: AbsenceCalendarGroupBy;
    };

export const buildAbsenceCalendarDmDelivery = async (
  config: AppConfig,
  params: AbsenceCalendarDmDeliveryParams
): Promise<AbsenceCalendarDmDelivery | string> => {
  const validation = validateAbsenceRange(params.from, params.to, params.todayJst);
  if (!validation.ok) {
    return formatAbsenceRangeValidationError(validation.error);
  }
  if (params.targetType === "usergroup") {
    if (!isSlackUsergroupId(params.usergroupId)) {
      return "ユーザグループの指定が正しくありません。";
    }
  } else if (!isSlackChannelId(params.channelId)) {
    return "チャンネルの指定が正しくありません。";
  }

  const dbSchema = await checkDbSchema(config);
  if (dbSchema !== "ok") {
    return "データベースの準備が完了していません。";
  }

  let records;
  let headerBase: string;
  if (params.targetType === "usergroup") {
    let memberIds: string[];
    try {
      memberIds = await listUsergroupMembers(config, params.usergroupId);
    } catch (error) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "calendar_usergroup_members_failed",
          usergroup_id: params.usergroupId,
          message: error instanceof Error ? error.message : String(error)
        })
      );
      return "ユーザグループのメンバー取得に失敗しました。";
    }
    records = await listAbsencesOverlappingRangeForUsers(
      config,
      params.from,
      params.to,
      memberIds
    );
    headerBase = `<!subteam^${params.usergroupId}> の不在カレンダー (${params.from} 〜 ${params.to} JST)`;
  } else {
    records = await listAbsencesOverlappingRangeForChannel(
      config,
      params.from,
      params.to,
      params.channelId
    );
    headerBase = `<#${params.channelId}> の不在カレンダー (${params.from} 〜 ${params.to} JST)`;
  }
  const groupBy: AbsenceCalendarGroupBy = params.groupBy === "user" ? "user" : "day";
  const groupBySuffix = groupBy === "user" ? "（人別）" : "";
  const totalCount = records.length;
  if (totalCount === 0) {
    return {
      parentText: `${headerBase}${groupBySuffix}: 0件\n（該当なし）`,
      threadTexts: [],
      totalCount,
      truncated: false
    };
  }

  if (groupBy === "user") {
    const groups = groupAbsencesByUser(records, params.from, params.to);
    const totalUsers = groups.length;
    const parentText = `${headerBase}（人別）: ${totalCount}件 / ${totalUsers}人`;
    const { threadTexts, truncated } = buildCalendarThreadTexts(
      flattenAbsenceCalendarUserGroups(groups)
    );
    return { parentText, threadTexts, totalCount, truncated };
  }

  const groups = groupAbsencesByJstDay(records, params.from, params.to);
  const totalDays = groups.length;
  const parentText = `${headerBase}: ${totalCount}件 / ${totalDays}日`;
  const { threadTexts, truncated } = buildCalendarThreadTexts(flattenAbsenceCalendarDayGroups(groups));
  return { parentText, threadTexts, totalCount, truncated };
};

export const buildCalendarDmAckMessage = (result: AbsenceCalendarDmDeliveryResult): string => {
  if (!result.parentOk) {
    return "Bot DM への送信に失敗しました。Bot をブロックしていないか確認してください。";
  }
  if (result.emptyResult) {
    return "Bot DM に送りました（該当なし）。";
  }
  if (result.threadFailed > 0) {
    return "Bot DM に送りましたが、一部の表示に失敗しました。DM を確認してください。";
  }
  if (result.truncated) {
    return "Bot DM に送りました（表示件数の上限により省略あり）。";
  }
  return "Bot DM に不在カレンダーを送りました。";
};

export const deliverAbsenceCalendarToDm = async (
  config: AppConfig,
  params: {
    userId: string;
    parentText: string;
    threadTexts: string[];
    truncated: boolean;
  }
): Promise<AbsenceCalendarDmDeliveryResult> => {
  const emptyResult = params.threadTexts.length === 0;
  let parentOk = false;
  let threadSent = 0;
  let threadFailed = 0;
  const truncated = params.truncated;

  try {
    const dmChannelId = await slackApi.openDirectMessage(config, params.userId);
    const parentPosted = await slackApi.postChannelMessage(config, dmChannelId, params.parentText);
    const parentTs = parentPosted.ts;
    if (!parentTs) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "calendar_dm_delivery",
          parent_ok: false,
          thread_sent: 0,
          thread_failed: params.threadTexts.length,
          truncated
        })
      );
      return { parentOk: false, threadSent: 0, threadFailed: params.threadTexts.length, truncated, emptyResult };
    }
    parentOk = true;

    for (const threadText of params.threadTexts) {
      try {
        await slackApi.postChannelMessage(config, dmChannelId, threadText, undefined, parentTs);
        threadSent += 1;
      } catch (error) {
        threadFailed += 1;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "calendar_dm_delivery_thread_failed",
            user_id: params.userId,
            message: error instanceof Error ? error.message : String(error)
          })
        );
      }
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "calendar_dm_delivery",
        parent_ok: false,
        thread_sent: threadSent,
        thread_failed: threadFailed + Math.max(0, params.threadTexts.length - threadSent),
        truncated,
        message: error instanceof Error ? error.message : String(error)
      })
    );
    return {
      parentOk: false,
      threadSent,
      threadFailed: threadFailed + Math.max(0, params.threadTexts.length - threadSent),
      truncated,
      emptyResult
    };
  }

  console.log(
    JSON.stringify({
      level: "info",
      event: "calendar_dm_delivery",
      parent_ok: parentOk,
      thread_sent: threadSent,
      thread_failed: threadFailed,
      truncated
    })
  );
  return { parentOk, threadSent, threadFailed, truncated, emptyResult };
};

export const filterUsergroupsByQuery = (
  groups: SlackUsergroupOption[],
  query: string
): SlackUsergroupOption[] => {
  const normalized = query.trim().replace(/^@+/, "").toLowerCase();
  if (!normalized) return groups;
  return groups.filter(
    (group) =>
      group.handle.toLowerCase().includes(normalized) ||
      group.name.toLowerCase().includes(normalized)
  );
};

const formatUsergroupOptionText = (group: SlackUsergroupOption): string => {
  const raw =
    group.name && group.name !== group.handle ? `@${group.handle} (${group.name})` : `@${group.handle}`;
  if (raw.length <= SLACK_OPTION_TEXT_MAX) return raw;
  return `${raw.slice(0, SLACK_OPTION_TEXT_MAX - 1)}…`;
};

export const buildUsergroupSelectOptions = (
  groups: SlackUsergroupOption[],
  query: string
): SlackSelectOption[] =>
  filterUsergroupsByQuery(groups, query)
    .slice(0, SLACK_SELECT_MAX_OPTIONS)
    .map((group) => ({
      text: { type: "plain_text" as const, text: formatUsergroupOptionText(group) },
      value: group.id
    }));

export const buildAbsenceCalendarModalView = (params: {
  userId: string;
  responseUrl: string;
  todayJst: string;
  initialChannelId?: string;
  targetType?: CalendarTargetType;
  initialGroupBy?: AbsenceCalendarGroupBy;
  usergroups?: SlackUsergroupOption[];
  usergroupsFetchFailed?: boolean;
  initialFrom?: string;
  initialTo?: string;
}): Record<string, unknown> => {
  const targetType: CalendarTargetType = params.targetType ?? "channel";
  const groupBy: AbsenceCalendarGroupBy = params.initialGroupBy === "user" ? "user" : "day";
  const initialFrom = params.initialFrom || params.todayJst;
  const initialTo = params.initialTo || params.todayJst;

  const channelTargetOption = {
    text: { type: "plain_text", text: "通知チャンネル" },
    value: "channel"
  };
  const usergroupTargetOption = {
    text: { type: "plain_text", text: "ユーザグループ" },
    value: "usergroup"
  };
  const dayGroupByOption = {
    text: { type: "plain_text", text: "日付別" },
    value: "day"
  };
  const userGroupByOption = {
    text: { type: "plain_text", text: "人別" },
    value: "user"
  };

  const contextText =
    targetType === "usergroup"
      ? "選んだユーザグループのメンバーの*予定*をすべて表示します（通知先問わず）。終了済みの予定は日次削除のため一覧に出ません。開始日は今日以降、最大 92 日です。結果は PASR Bot の DM に送られます（本人のみ・後から見返せます）。"
      : "通知チャンネルに届け先指定された*予定*のみ表示します。終了済みの予定は日次削除のため一覧に出ません。開始日は今日以降、最大 92 日です。結果は PASR Bot の DM に送られます（本人のみ・後から見返せます）。";

  const targetBlocks: Array<Record<string, unknown>> = [];
  if (targetType === "usergroup") {
    const allGroups = params.usergroups ?? [];
    if (params.usergroupsFetchFailed) {
      targetBlocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: "ユーザグループ一覧の取得に失敗しました。しばらくしてから再度お試しください。"
        }
      });
    } else if (allGroups.length === 0) {
      targetBlocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: "利用可能なユーザグループが見つかりませんでした。"
        }
      });
    } else {
      targetBlocks.push({
        type: "input",
        block_id: USERGROUP_BLOCK_ID,
        label: { type: "plain_text", text: "ユーザグループ" },
        element: {
          type: "external_select",
          action_id: CALENDAR_USERGROUP_SELECT_ACTION_ID,
          placeholder: { type: "plain_text", text: "ユーザグループを検索" },
          min_query_length: 0
        }
      });
    }
  } else {
    const channelElement: Record<string, unknown> = {
      type: "conversations_select",
      action_id: "notify_channel_select",
      placeholder: { type: "plain_text", text: "通知チャンネルを選択" },
      filter: { include: ["public", "private"] }
    };
    if (params.initialChannelId && isSlackChannelId(params.initialChannelId)) {
      channelElement.initial_conversation = params.initialChannelId;
    }
    targetBlocks.push({
      type: "input",
      block_id: CHANNEL_BLOCK_ID,
      label: { type: "plain_text", text: "通知チャンネル" },
      element: channelElement
    });
  }

  return {
    type: "modal",
    callback_id: ABSENCE_CALENDAR_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify({
      userId: params.userId,
      responseUrl: params.responseUrl,
      targetType,
      initialChannelId: params.initialChannelId
    }),
    title: { type: "plain_text", text: "不在カレンダー" },
    submit: { type: "plain_text", text: "表示" },
    close: { type: "plain_text", text: "キャンセル" },
    blocks: [
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: contextText
          }
        ]
      },
      {
        type: "input",
        block_id: TARGET_TYPE_BLOCK_ID,
        dispatch_action: true,
        label: { type: "plain_text", text: "表示対象" },
        element: {
          type: "radio_buttons",
          action_id: CALENDAR_TARGET_TYPE_ACTION_ID,
          initial_option: targetType === "usergroup" ? usergroupTargetOption : channelTargetOption,
          options: [channelTargetOption, usergroupTargetOption]
        }
      },
      {
        type: "input",
        block_id: GROUP_BY_BLOCK_ID,
        label: { type: "plain_text", text: "出力形式" },
        element: {
          type: "radio_buttons",
          action_id: CALENDAR_GROUP_BY_ACTION_ID,
          initial_option: groupBy === "user" ? userGroupByOption : dayGroupByOption,
          options: [dayGroupByOption, userGroupByOption]
        }
      },
      {
        type: "input",
        block_id: START_BLOCK_ID,
        label: { type: "plain_text", text: "開始日" },
        element: {
          type: "datepicker",
          action_id: "start_date",
          initial_date: initialFrom,
          placeholder: { type: "plain_text", text: "開始日を選択" }
        }
      },
      {
        type: "input",
        block_id: END_BLOCK_ID,
        label: { type: "plain_text", text: "終了日" },
        element: {
          type: "datepicker",
          action_id: "end_date",
          initial_date: initialTo,
          placeholder: { type: "plain_text", text: "終了日を選択" }
        }
      },
      ...targetBlocks
    ]
  };
};

export const openAbsenceCalendarModal = async (
  config: AppConfig,
  params: {
    triggerId: string;
    userId: string;
    responseUrl: string;
    initialChannelId?: string;
  }
): Promise<void> => {
  const { day: todayJst } = getJstDateParts();
  await slackApi.openModal(
    config,
    params.triggerId,
    buildAbsenceCalendarModalView({
      userId: params.userId,
      responseUrl: params.responseUrl,
      todayJst,
      initialChannelId: params.initialChannelId
    })
  );
};

const handleAbsenceCalendarModalAction = (
  config: AppConfig,
  payload: SlackInteractionPayload
): AbsenceCalendarInteractionResult => {
  const metadata = parseAbsenceCalendarMetadata(payload.view?.private_metadata ?? "");
  const viewId = payload.view?.id ?? "";
  const viewHash = payload.view?.hash;
  if (!metadata || !viewId) {
    return { ok: true };
  }
  const actorUserId = payload.user?.id ?? "";
  if (actorUserId !== metadata.userId) {
    return { ok: true };
  }

  const action = payload.actions?.[0];
  const values = payload.view?.state?.values ?? {};
  const nextTargetType = parseTargetType(action?.selected_option?.value);
  const currentGroupBy = parseGroupBy(
    parseSelectedOptionValue(values[GROUP_BY_BLOCK_ID]?.[CALENDAR_GROUP_BY_ACTION_ID])
  );
  const currentFrom = parseDateValue(values[START_BLOCK_ID]?.start_date);
  const currentTo = parseDateValue(values[END_BLOCK_ID]?.end_date);
  const currentChannel = parseSelectedChannel(values[CHANNEL_BLOCK_ID]?.notify_channel_select);
  const initialChannelId = currentChannel || metadata.initialChannelId;

  return {
    ok: true,
    followUp: async () => {
      try {
        const { day: todayJst } = getJstDateParts();
        const usergroupList =
          nextTargetType === "usergroup" ? await listActiveUsergroups(config) : undefined;
        await slackApi.updateModal(
          config,
          viewId,
          buildAbsenceCalendarModalView({
            userId: metadata.userId,
            responseUrl: metadata.responseUrl,
            todayJst,
            initialChannelId,
            targetType: nextTargetType,
            initialGroupBy: currentGroupBy,
            usergroups: usergroupList?.ok ? usergroupList.usergroups : undefined,
            usergroupsFetchFailed: usergroupList ? !usergroupList.ok : false,
            initialFrom: currentFrom || todayJst,
            initialTo: currentTo || todayJst
          }),
          viewHash
        );
      } catch (error) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "calendar_modal_update_failed",
            user_id: metadata.userId,
            message: error instanceof Error ? error.message : String(error)
          })
        );
      }
    }
  };
};

const handleAbsenceCalendarSubmission = async (
  config: AppConfig,
  payload: SlackInteractionPayload
): Promise<AbsenceCalendarInteractionResult> => {
  const metadata = parseAbsenceCalendarMetadata(payload.view?.private_metadata ?? "");
  if (!metadata) {
    return {
      ok: false,
      error: "フォーム情報の読み取りに失敗しました。もう一度 /pasr calendar を実行してください。",
      errorBlockId: START_BLOCK_ID
    };
  }
  const actorUserId = payload.user?.id ?? "";
  if (actorUserId !== metadata.userId) {
    return { ok: false, error: "本人以外は実行できません。", errorBlockId: START_BLOCK_ID };
  }

  const values = payload.view?.state?.values ?? {};
  const selectedTargetType = parseSelectedOptionValue(
    values[TARGET_TYPE_BLOCK_ID]?.[CALENDAR_TARGET_TYPE_ACTION_ID]
  );
  const targetType: CalendarTargetType = selectedTargetType
    ? parseTargetType(selectedTargetType)
    : (metadata.targetType ?? "channel");
  const groupBy: AbsenceCalendarGroupBy = parseGroupBy(
    parseSelectedOptionValue(values[GROUP_BY_BLOCK_ID]?.[CALENDAR_GROUP_BY_ACTION_ID])
  );
  const from = parseDateValue(values[START_BLOCK_ID]?.start_date);
  const to = parseDateValue(values[END_BLOCK_ID]?.end_date);
  const { day: todayJst } = getJstDateParts();

  const rangeValidation = validateAbsenceRange(from, to, todayJst);
  if (!rangeValidation.ok) {
    return {
      ok: false,
      error: formatAbsenceRangeValidationError(rangeValidation.error),
      errorBlockId: absenceRangeErrorBlockId(rangeValidation.error)
    };
  }

  let deliveryParams: AbsenceCalendarDmDeliveryParams;
  if (targetType === "usergroup") {
    const usergroupId = parseSelectedOptionValue(
      values[USERGROUP_BLOCK_ID]?.[CALENDAR_USERGROUP_SELECT_ACTION_ID]
    );
    if (!isSlackUsergroupId(usergroupId)) {
      const hasUsergroupSelect = Boolean(values[USERGROUP_BLOCK_ID]);
      return {
        ok: false,
        error: hasUsergroupSelect
          ? "ユーザグループを選択してください。"
          : "ユーザグループを選択できません。表示が切り替わるまで待つか、通知チャンネルを選択してください。",
        errorBlockId: hasUsergroupSelect ? USERGROUP_BLOCK_ID : TARGET_TYPE_BLOCK_ID
      };
    }
    deliveryParams = {
      targetType: "usergroup",
      usergroupId,
      from,
      to,
      todayJst,
      groupBy
    };
  } else {
    const channelId = parseSelectedChannel(values[CHANNEL_BLOCK_ID]?.notify_channel_select);
    if (!isSlackChannelId(channelId)) {
      const hasChannelSelect = Boolean(values[CHANNEL_BLOCK_ID]);
      return {
        ok: false,
        error: hasChannelSelect
          ? "通知チャンネルを選択してください。"
          : "通知チャンネルを選択できません。表示が切り替わるまで待つか、ユーザグループを選択してください。",
        errorBlockId: hasChannelSelect ? CHANNEL_BLOCK_ID : TARGET_TYPE_BLOCK_ID
      };
    }
    deliveryParams = {
      targetType: "channel",
      channelId,
      from,
      to,
      todayJst,
      groupBy
    };
  }

  const responseUrl = metadata.responseUrl || payload.response_url || "";

  return {
    ok: true,
    followUp: async () => {
      try {
        const delivery = await buildAbsenceCalendarDmDelivery(config, deliveryParams);
        if (typeof delivery === "string") {
          await deliverAdminEphemeralReply(
            config,
            { userId: metadata.userId, responseUrl },
            delivery
          );
          return;
        }
        const result = await deliverAbsenceCalendarToDm(config, {
          userId: metadata.userId,
          parentText: delivery.parentText,
          threadTexts: delivery.threadTexts,
          truncated: delivery.truncated
        });
        await deliverAdminEphemeralReply(
          config,
          { userId: metadata.userId, responseUrl },
          buildCalendarDmAckMessage({
            ...result,
            emptyResult: delivery.totalCount === 0
          })
        );
      } catch (error) {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "calendar_dm_delivery_failed",
            user_id: metadata.userId,
            message: error instanceof Error ? error.message : String(error)
          })
        );
        await deliverAdminEphemeralReply(
          config,
          { userId: metadata.userId, responseUrl },
          "Bot DM への送信に失敗しました。Bot をブロックしていないか確認してください。"
        );
      }
    }
  };
};

const handleAbsenceCalendarSuggestion = async (
  config: AppConfig,
  payload: SlackInteractionPayload
): Promise<AbsenceCalendarInteractionResult> => {
  if (
    payload.action_id !== CALENDAR_USERGROUP_SELECT_ACTION_ID ||
    payload.view?.callback_id !== ABSENCE_CALENDAR_MODAL_CALLBACK_ID
  ) {
    return { ok: true, options: [] };
  }
  const metadata = parseAbsenceCalendarMetadata(payload.view?.private_metadata ?? "");
  const actorUserId = payload.user?.id ?? "";
  if (!metadata || !actorUserId || actorUserId !== metadata.userId) {
    return { ok: true, options: [] };
  }
  const listed = await listActiveUsergroups(config);
  if (!listed.ok) return { ok: true, options: [] };
  return { ok: true, options: buildUsergroupSelectOptions(listed.usergroups, payload.value ?? "") };
};

export const handleAbsenceCalendarInteraction = async (
  config: AppConfig,
  payload: SlackInteractionPayload
): Promise<AbsenceCalendarInteractionResult> => {
  if (payload.type === "block_suggestion") {
    return handleAbsenceCalendarSuggestion(config, payload);
  }
  if (payload.type === "view_submission" && payload.view?.callback_id === ABSENCE_CALENDAR_MODAL_CALLBACK_ID) {
    return handleAbsenceCalendarSubmission(config, payload);
  }
  if (
    payload.type === "block_actions" &&
    payload.view?.callback_id === ABSENCE_CALENDAR_MODAL_CALLBACK_ID &&
    payload.actions?.[0]?.action_id === CALENDAR_TARGET_TYPE_ACTION_ID
  ) {
    return handleAbsenceCalendarModalAction(config, payload);
  }
  return { ok: true };
};
