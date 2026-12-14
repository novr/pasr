import type { AppConfig } from "../config";
import { DEFAULT_ABSENCE_TYPE, type AbsenceRecord } from "../domain/absence";
import { isSlackChannelId } from "../domain/absence-range";
import { getDb } from "./client";
import { serializeJsonArray } from "./json-columns";
import { rowToAbsenceRecord, type AbsenceRow } from "./row-mapper";
import { checkAbsenceTimeSchema, DbSchemaMismatchError } from "./schema-check";

const nowIso = (): string => new Date().toISOString();

const hasStoredTime = (record: { startTime?: string; endTime?: string }): boolean =>
  Boolean(record.startTime || record.endTime);

const assertTimeColumnsWhenNeeded = async (
  config: AppConfig,
  record: { startTime?: string; endTime?: string }
): Promise<boolean> => {
  const ready = (await checkAbsenceTimeSchema(config)) === "ok";
  if (!ready && hasStoredTime(record)) {
    throw new DbSchemaMismatchError();
  }
  return ready;
};

export const createAbsence = async (
  config: AppConfig,
  record: Omit<AbsenceRecord, "itemId"> & { itemId?: string }
): Promise<AbsenceRecord> => {
  const db = getDb(config);
  const id = record.itemId && record.itemId.length > 0 ? record.itemId : crypto.randomUUID();
  const timestamp = nowIso();
  const withTime = await assertTimeColumnsWhenNeeded(config, record);
  const statement = withTime
    ? db.prepare(
        `INSERT INTO absences (
        id, target_user, start_date, end_date, absence_type,
        notify_channels, notify_users, note, start_time, end_time, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
    : db.prepare(
        `INSERT INTO absences (
        id, target_user, start_date, end_date, absence_type,
        notify_channels, notify_users, note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
  const values = [
    id,
    record.targetUser,
    record.startDate,
    record.endDate,
    record.absenceType ?? DEFAULT_ABSENCE_TYPE,
    serializeJsonArray(record.notifyChannels),
    serializeJsonArray(record.notifyUsers),
    record.note ?? null
  ];
  if (withTime) {
    values.push(record.startTime ?? null, record.endTime ?? null);
  }
  values.push(timestamp, timestamp);
  await statement.bind(...values).run();
  const created = await getAbsenceById(config, id);
  if (!created) throw new Error("absence create verification failed");
  return created;
};

export const updateAbsence = async (config: AppConfig, record: AbsenceRecord): Promise<void> => {
  const db = getDb(config);
  const withTime = await assertTimeColumnsWhenNeeded(config, record);
  const statement = withTime
    ? db.prepare(
        `UPDATE absences SET
        target_user = ?, start_date = ?, end_date = ?, absence_type = ?,
        notify_channels = ?, notify_users = ?, note = ?, start_time = ?, end_time = ?, updated_at = ?
       WHERE id = ?`
      )
    : db.prepare(
        `UPDATE absences SET
        target_user = ?, start_date = ?, end_date = ?, absence_type = ?,
        notify_channels = ?, notify_users = ?, note = ?, updated_at = ?
       WHERE id = ?`
      );
  const values: unknown[] = [
    record.targetUser,
    record.startDate,
    record.endDate,
    record.absenceType ?? DEFAULT_ABSENCE_TYPE,
    serializeJsonArray(record.notifyChannels),
    serializeJsonArray(record.notifyUsers),
    record.note ?? null
  ];
  if (withTime) {
    values.push(record.startTime ?? null, record.endTime ?? null);
  }
  values.push(nowIso(), record.itemId);
  await statement.bind(...values).run();
};

export const deleteAbsenceById = async (config: AppConfig, id: string): Promise<void> => {
  await getDb(config).prepare("DELETE FROM absences WHERE id = ?").bind(id).run();
};

export const getAbsenceById = async (config: AppConfig, id: string): Promise<AbsenceRecord | undefined> => {
  const row = await getDb(config).prepare("SELECT * FROM absences WHERE id = ?").bind(id).first<AbsenceRow>();
  return row ? rowToAbsenceRecord(row) : undefined;
};

export const listAbsencesByUserFuture = async (
  config: AppConfig,
  userId: string,
  todayJst: string,
  options?: { limit?: number }
): Promise<AbsenceRecord[]> => {
  const limit = options?.limit;
  const sql =
    limit !== undefined
      ? `SELECT * FROM absences
       WHERE target_user = ? AND end_date >= ?
       ORDER BY start_date ASC, id ASC
       LIMIT ?`
      : `SELECT * FROM absences
       WHERE target_user = ? AND end_date >= ?
       ORDER BY start_date ASC, id ASC`;
  const statement = getDb(config).prepare(sql);
  const result =
    limit !== undefined
      ? await statement.bind(userId, todayJst, limit).all<AbsenceRow>()
      : await statement.bind(userId, todayJst).all<AbsenceRow>();
  return (result.results ?? []).map(rowToAbsenceRecord);
};

export const listAbsencesByUserActiveOnDate = async (
  config: AppConfig,
  userId: string,
  todayJst: string
): Promise<AbsenceRecord[]> => {
  const result = await getDb(config)
    .prepare(
      `SELECT * FROM absences
       WHERE target_user = ? AND start_date <= ? AND end_date >= ?
       ORDER BY start_date ASC, id ASC`
    )
    .bind(userId, todayJst, todayJst)
    .all<AbsenceRow>();
  return (result.results ?? []).map(rowToAbsenceRecord);
};

export const listAllAbsences = async (config: AppConfig): Promise<AbsenceRecord[]> => {
  const result = await getDb(config)
    .prepare("SELECT * FROM absences ORDER BY start_date ASC, id ASC")
    .all<AbsenceRow>();
  return (result.results ?? []).map(rowToAbsenceRecord);
};

export const listAbsencesActiveOnDate = async (
  config: AppConfig,
  todayJst: string,
  options?: { limit: number; offset: number }
): Promise<AbsenceRecord[]> => {
  if (options) {
    const result = await getDb(config)
      .prepare(
        `SELECT * FROM absences
         WHERE start_date <= ? AND end_date >= ?
         ORDER BY start_date ASC, id ASC
         LIMIT ? OFFSET ?`
      )
      .bind(todayJst, todayJst, options.limit, options.offset)
      .all<AbsenceRow>();
    return (result.results ?? []).map(rowToAbsenceRecord);
  }
  const result = await getDb(config)
    .prepare(
      `SELECT * FROM absences
       WHERE start_date <= ? AND end_date >= ?
       ORDER BY start_date ASC, id ASC`
    )
    .bind(todayJst, todayJst)
    .all<AbsenceRow>();
  return (result.results ?? []).map(rowToAbsenceRecord);
};

export const countAbsencesActiveOnDate = async (
  config: AppConfig,
  todayJst: string
): Promise<number> => {
  const row = await getDb(config)
    .prepare(
      `SELECT COUNT(*) AS count FROM absences
       WHERE start_date <= ? AND end_date >= ?`
    )
    .bind(todayJst, todayJst)
    .first<{ count: number }>();
  return row?.count ?? 0;
};

const NOTIFY_CHANNEL_JSON_MATCH_SQL =
  "EXISTS (SELECT 1 FROM json_each(notify_channels) AS nc WHERE nc.value = ?)";

export const countAbsencesOverlappingRangeForChannel = async (
  config: AppConfig,
  fromJst: string,
  toJst: string,
  channelId: string
): Promise<number> => {
  if (!isSlackChannelId(channelId)) return 0;
  const row = await getDb(config)
    .prepare(
      `SELECT COUNT(*) AS count FROM absences
       WHERE start_date <= ? AND end_date >= ? AND ${NOTIFY_CHANNEL_JSON_MATCH_SQL}`
    )
    .bind(toJst, fromJst, channelId)
    .first<{ count: number }>();
  return row?.count ?? 0;
};

export const listAbsencesOverlappingRangeForChannel = async (
  config: AppConfig,
  fromJst: string,
  toJst: string,
  channelId: string,
  options?: { limit: number; offset: number }
): Promise<AbsenceRecord[]> => {
  if (!isSlackChannelId(channelId)) return [];
  const limitClause = options ? " LIMIT ? OFFSET ?" : "";
  const result = await getDb(config)
    .prepare(
      `SELECT * FROM absences
       WHERE start_date <= ? AND end_date >= ? AND ${NOTIFY_CHANNEL_JSON_MATCH_SQL}
       ORDER BY start_date ASC, id ASC${limitClause}`
    )
    .bind(
      ...(options
        ? [toJst, fromJst, channelId, options.limit, options.offset]
        : [toJst, fromJst, channelId])
    )
    .all<AbsenceRow>();
  return (result.results ?? []).map(rowToAbsenceRecord);
};

export const listAbsencesOverlappingRangeForUsers = async (
  config: AppConfig,
  fromJst: string,
  toJst: string,
  userIds: string[]
): Promise<AbsenceRecord[]> => {
  const uniqueUserIds = [...new Set(userIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  if (uniqueUserIds.length === 0) return [];
  const result = await getDb(config)
    .prepare(
      `SELECT * FROM absences
       WHERE start_date <= ? AND end_date >= ?
         AND target_user IN (SELECT value FROM json_each(?))
       ORDER BY start_date ASC, id ASC`
    )
    .bind(toJst, fromJst, JSON.stringify(uniqueUserIds))
    .all<AbsenceRow>();
  return (result.results ?? []).map(rowToAbsenceRecord);
};

export const listAbsenceIdsEndedBefore = async (
  config: AppConfig,
  todayJst: string
): Promise<string[]> => {
  const result = await getDb(config)
    .prepare("SELECT id FROM absences WHERE end_date < ?")
    .bind(todayJst)
    .all<{ id: string }>();
  return (result.results ?? []).map((row) => row.id);
};

export const countAbsences = async (config: AppConfig): Promise<number> => {
  const row = await getDb(config).prepare("SELECT COUNT(*) AS count FROM absences").first<{ count: number }>();
  return row?.count ?? 0;
};

export const insertAbsenceOrIgnore = async (
  config: AppConfig,
  record: AbsenceRecord,
  timestamps: { createdAt: string; updatedAt: string }
): Promise<boolean> => {
  const withTime = await assertTimeColumnsWhenNeeded(config, record);
  const db = getDb(config);
  const statement = withTime
    ? db.prepare(
        `INSERT OR IGNORE INTO absences (
        id, target_user, start_date, end_date, absence_type,
        notify_channels, notify_users, note, start_time, end_time, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
    : db.prepare(
        `INSERT OR IGNORE INTO absences (
        id, target_user, start_date, end_date, absence_type,
        notify_channels, notify_users, note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
  const values: unknown[] = [
    record.itemId,
    record.targetUser,
    record.startDate,
    record.endDate,
    record.absenceType ?? DEFAULT_ABSENCE_TYPE,
    serializeJsonArray(record.notifyChannels),
    serializeJsonArray(record.notifyUsers),
    record.note ?? null
  ];
  if (withTime) {
    values.push(record.startTime ?? null, record.endTime ?? null);
  }
  values.push(timestamps.createdAt, timestamps.updatedAt);
  const result = await statement.bind(...values).run();
  return (result.meta.changes ?? 0) > 0;
};
