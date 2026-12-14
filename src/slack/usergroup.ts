import type { AppConfig } from "../config";
import { SlackApiError, slackApiFormPost, slackApiPost } from "./client";

type UsergroupUsersListResponse = {
  users?: string[];
};

type UsergroupsListResponse = {
  usergroups?: Array<{
    id?: string;
    handle?: string;
    name?: string;
    date_delete?: number;
  }>;
};

export type SlackUsergroupOption = {
  id: string;
  handle: string;
  name: string;
};

const mergeUserIds = (current: string[], userId: string): string[] => {
  const merged = [...current];
  if (!merged.includes(userId)) merged.push(userId);
  return merged;
};

const toUsersCsv = (userIds: string[]): string => userIds.join(",");

const warnUsergroupAddFailed = (
  userId: string,
  usergroupId: string,
  error: unknown,
  retried: boolean
): void => {
  const payload: Record<string, unknown> = {
    level: "warn",
    event: "pasr_usergroup_add_failed",
    user_id: userId,
    usergroup_id: usergroupId,
    retried
  };
  if (error instanceof SlackApiError) {
    payload.slack_error = error.slackError;
    payload.slack_method = error.method;
  } else {
    payload.message = error instanceof Error ? error.message : String(error);
  }
  console.warn(JSON.stringify(payload));
};

export const listUsergroupMembers = async (config: AppConfig, groupId: string): Promise<string[]> => {
  const response = await slackApiFormPost<UsergroupUsersListResponse>(config, "usergroups.users.list", {
    usergroup: groupId
  });
  return response.users ?? [];
};

export type ListActiveUsergroupsResult =
  | { ok: true; usergroups: SlackUsergroupOption[] }
  | { ok: false };

export const listActiveUsergroups = async (
  config: AppConfig
): Promise<ListActiveUsergroupsResult> => {
  try {
    const response = await slackApiFormPost<UsergroupsListResponse>(config, "usergroups.list", {
      include_disabled: false
    });
    const groups = response.usergroups ?? [];
    const usergroups = groups
      .filter(
        (group): group is { id: string; handle: string; name?: string; date_delete?: number } =>
          typeof group.id === "string" &&
          group.id.trim().length > 0 &&
          typeof group.handle === "string" &&
          group.handle.trim().length > 0 &&
          (!group.date_delete || group.date_delete === 0)
      )
      .map((group) => {
        const handle = group.handle.trim();
        return {
          id: group.id.trim(),
          handle,
          name: typeof group.name === "string" && group.name.trim().length > 0 ? group.name.trim() : handle
        };
      })
      .sort((a, b) => a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id));
    return { ok: true, usergroups };
  } catch (error) {
    const payload: Record<string, unknown> = {
      level: "warn",
      event: "pasr_usergroup_list_failed"
    };
    if (error instanceof SlackApiError) {
      payload.slack_error = error.slackError;
      payload.slack_method = error.method;
    } else {
      payload.message = error instanceof Error ? error.message : String(error);
    }
    console.warn(JSON.stringify(payload));
    return { ok: false };
  }
};

const updateUsergroupMembers = async (
  config: AppConfig,
  groupId: string,
  userIds: string[]
): Promise<void> => {
  await slackApiPost(config, "usergroups.users.update", {
    usergroup: groupId,
    users: toUsersCsv(userIds)
  });
};

export const addUserToPasrUsergroup = async (config: AppConfig, userId: string): Promise<void> => {
  const groupId = config.pasrUsersUsergroupId;
  if (!groupId) return;

  let retried = false;
  try {
    const current = await listUsergroupMembers(config, groupId);
    if (current.includes(userId)) return;

    const attemptUpdate = async (members: string[]) => {
      await updateUsergroupMembers(config, groupId, mergeUserIds(members, userId));
    };

    try {
      await attemptUpdate(current);
    } catch {
      retried = true;
      const refreshed = await listUsergroupMembers(config, groupId);
      if (refreshed.includes(userId)) return;
      await attemptUpdate(refreshed);
    }
  } catch (error) {
    warnUsergroupAddFailed(userId, groupId, error, retried);
  }
};
