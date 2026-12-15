import type { AppConfig } from "../config";
import { SlackApiError, slackApiFormPost } from "./client";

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

const USERGROUP_LIST_CACHE_KEY = "pasr:usergroups:active";
const USERGROUP_LIST_CACHE_TTL_SEC = 60;

const readCachedUsergroups = async (config: AppConfig): Promise<SlackUsergroupOption[] | undefined> => {
  try {
    const raw = await config.stateKv.get(USERGROUP_LIST_CACHE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const groups = parsed.filter(
      (group): group is SlackUsergroupOption =>
        !!group &&
        typeof group === "object" &&
        typeof (group as SlackUsergroupOption).id === "string" &&
        typeof (group as SlackUsergroupOption).handle === "string" &&
        typeof (group as SlackUsergroupOption).name === "string"
    );
    return groups.length === parsed.length ? groups : undefined;
  } catch {
    return undefined;
  }
};

export const listActiveUsergroups = async (
  config: AppConfig
): Promise<ListActiveUsergroupsResult> => {
  const cached = await readCachedUsergroups(config);
  if (cached) return { ok: true, usergroups: cached };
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
    try {
      await config.stateKv.put(USERGROUP_LIST_CACHE_KEY, JSON.stringify(usergroups), {
        expirationTtl: USERGROUP_LIST_CACHE_TTL_SEC
      });
    } catch (cacheError) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "pasr_usergroup_list_cache_failed",
          message: cacheError instanceof Error ? cacheError.message : String(cacheError)
        })
      );
    }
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
  await slackApiFormPost(config, "usergroups.users.update", {
    usergroup: groupId,
    users: toUsersCsv(userIds)
  });
};

const NON_RETRYABLE_SLACK_ERRORS = new Set([
  "missing_scope",
  "not_authed",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "no_such_subteam",
  "paid_teams_only",
  "permission_denied",
  "subteam_max_users_exceeded",
  "users_list_not_supplied"
]);

const INVALID_USER_SLACK_ERRORS = new Set(["invalid_users", "user_not_found"]);

const isNonRetryableSlackError = (error: unknown): boolean =>
  error instanceof SlackApiError && NON_RETRYABLE_SLACK_ERRORS.has(error.slackError);

const isInvalidUserSlackError = (error: unknown): boolean =>
  error instanceof SlackApiError && INVALID_USER_SLACK_ERRORS.has(error.slackError);

const findMissingUserIds = (current: string[], targetUserIds: string[]): string[] => {
  const currentSet = new Set(current);
  return targetUserIds.filter((id) => !currentSet.has(id));
};

const logUsergroupSynced = (
  usergroupId: string,
  addedCount: number,
  totalCount: number,
  options?: { runId?: string; failedCount?: number }
): void => {
  console.log(
    JSON.stringify({
      level: "info",
      event: "pasr_usergroup_synced",
      ...(options?.runId ? { run_id: options.runId } : {}),
      usergroup_id: usergroupId,
      added_count: addedCount,
      ...(options?.failedCount ? { failed_count: options.failedCount } : {}),
      total_count: totalCount
    })
  );
};

const warnUsergroupSyncUserFailed = (
  usergroupId: string,
  userId: string,
  error: unknown,
  runId?: string
): void => {
  const payload: Record<string, unknown> = {
    level: "warn",
    event: "pasr_usergroup_sync_user_failed",
    ...(runId ? { run_id: runId } : {}),
    usergroup_id: usergroupId,
    user_id: userId
  };
  if (error instanceof SlackApiError) {
    payload.slack_error = error.slackError;
    payload.slack_method = error.method;
  } else {
    payload.message = error instanceof Error ? error.message : String(error);
  }
  console.warn(JSON.stringify(payload));
};

const warnUsergroupSyncFailed = (
  usergroupId: string,
  targetCount: number,
  error: unknown,
  retried: boolean,
  runId?: string
): void => {
  const payload: Record<string, unknown> = {
    level: "warn",
    event: "pasr_usergroup_sync_failed",
    ...(runId ? { run_id: runId } : {}),
    usergroup_id: usergroupId,
    target_count: targetCount,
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

const syncMissingUsersIndividually = async (
  config: AppConfig,
  groupId: string,
  initialMembers: string[],
  missingUserIds: string[],
  runId?: string
): Promise<void> => {
  let workingMembers = [...new Set(initialMembers)];
  let addedCount = 0;
  let failedCount = 0;

  try {
    for (const userId of missingUserIds) {
      const nextMembers = mergeUserIds(workingMembers, userId);
      try {
        await updateUsergroupMembers(config, groupId, nextMembers);
        workingMembers = nextMembers;
        addedCount += 1;
      } catch (error) {
        if (isInvalidUserSlackError(error)) {
          failedCount += 1;
          warnUsergroupSyncUserFailed(groupId, userId, error, runId);
          continue;
        }
        throw error;
      }
    }
  } finally {
    if (addedCount > 0 || failedCount > 0) {
      logUsergroupSynced(groupId, addedCount, workingMembers.length, { runId, failedCount });
    }
  }
};

export const syncPasrUsersUsergroup = async (
  config: AppConfig,
  activeUserIds: string[],
  options?: { runId?: string }
): Promise<void> => {
  const groupId = config.pasrUsersUsergroupId;
  if (!groupId) return;

  const uniqueTargets = [...new Set(activeUserIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueTargets.length === 0) return;

  const runId = options?.runId;
  let retried = false;
  try {
    const current = [...new Set(await listUsergroupMembers(config, groupId))];
    const missing = findMissingUserIds(current, uniqueTargets);
    if (missing.length === 0) return;

    const merged = [...current, ...missing];
    try {
      await updateUsergroupMembers(config, groupId, merged);
      logUsergroupSynced(groupId, missing.length, merged.length, { runId });
    } catch (firstError) {
      if (isNonRetryableSlackError(firstError)) {
        throw firstError;
      }
      retried = true;
      const refreshed = [...new Set(await listUsergroupMembers(config, groupId))];
      const refreshedMissing = findMissingUserIds(refreshed, uniqueTargets);
      if (refreshedMissing.length === 0) return;

      // Isolate invalid/deactivated users so one bad ID does not block the rest of the batch.
      if (isInvalidUserSlackError(firstError) && refreshedMissing.length > 1) {
        await syncMissingUsersIndividually(config, groupId, refreshed, refreshedMissing, runId);
        return;
      }

      const refreshedMerged = [...refreshed, ...refreshedMissing];
      await updateUsergroupMembers(config, groupId, refreshedMerged);
      logUsergroupSynced(groupId, refreshedMissing.length, refreshedMerged.length, { runId });
    }
  } catch (error) {
    warnUsergroupSyncFailed(groupId, uniqueTargets.length, error, retried, runId);
  }
};

export const addUserToPasrUsergroup = async (config: AppConfig, userId: string): Promise<void> => {
  const groupId = config.pasrUsersUsergroupId;
  const trimmedUserId = userId.trim();
  if (!groupId || !trimmedUserId) return;

  let retried = false;
  try {
    const current = [...new Set(await listUsergroupMembers(config, groupId))];
    if (current.includes(trimmedUserId)) return;

    const attemptUpdate = async (members: string[]) => {
      await updateUsergroupMembers(config, groupId, mergeUserIds(members, trimmedUserId));
    };

    try {
      await attemptUpdate(current);
    } catch (firstError) {
      if (isNonRetryableSlackError(firstError)) {
        throw firstError;
      }
      retried = true;
      const refreshed = [...new Set(await listUsergroupMembers(config, groupId))];
      if (refreshed.includes(trimmedUserId)) return;
      await attemptUpdate(refreshed);
    }
  } catch (error) {
    warnUsergroupAddFailed(trimmedUserId, groupId, error, retried);
  }
};
