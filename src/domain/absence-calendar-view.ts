import type { AbsenceRecord } from "./absence";
import {
  escapeSlackMrkdwnText,
  formatAttendanceNoticeLine,
  formatDayClockLabel
} from "./absence-registration";
import { addJstDays, formatJstWeekdayShort } from "./jst-date";

export type AbsenceCalendarGroupBy = "day" | "user";

export type AbsenceCalendarDayEntry = {
  targetUser: string;
  note?: string;
  itemId: string;
  startDate: string;
  endDate: string;
  startTime?: string;
  endTime?: string;
};

export type AbsenceCalendarDayGroup = {
  date: string;
  entries: AbsenceCalendarDayEntry[];
};

export type AbsenceCalendarUserEntry = {
  itemId: string;
  startDate: string;
  endDate: string;
  startTime?: string;
  endTime?: string;
  note?: string;
};

export type AbsenceCalendarUserGroup = {
  targetUser: string;
  firstOverlapStart: string;
  entries: AbsenceCalendarUserEntry[];
};

export const formatAbsenceCalendarDayHeader = (date: string): string =>
  `*${date} (${formatJstWeekdayShort(date)})*`;

export const groupAbsencesByJstDay = (
  records: AbsenceRecord[],
  from: string,
  to: string
): AbsenceCalendarDayGroup[] => {
  const dayMap = new Map<string, Map<string, AbsenceCalendarDayEntry>>();

  for (const record of records) {
    const overlapStart = record.startDate > from ? record.startDate : from;
    const overlapEnd = record.endDate < to ? record.endDate : to;
    if (overlapStart > overlapEnd) continue;

    let cursor = overlapStart;
    while (cursor <= overlapEnd) {
      let dayEntries = dayMap.get(cursor);
      if (!dayEntries) {
        dayEntries = new Map();
        dayMap.set(cursor, dayEntries);
      }
      dayEntries.set(record.itemId, {
        targetUser: record.targetUser,
        note: record.note,
        itemId: record.itemId,
        startDate: record.startDate,
        endDate: record.endDate,
        startTime: record.startTime,
        endTime: record.endTime
      });
      if (cursor === overlapEnd) break;
      cursor = addJstDays(cursor, 1);
    }
  }

  return [...dayMap.keys()]
    .sort()
    .map((date) => ({
      date,
      entries: [...(dayMap.get(date)?.values() ?? [])].sort(
        (left, right) =>
          left.targetUser.localeCompare(right.targetUser) || left.itemId.localeCompare(right.itemId)
      )
    }));
};

export const flattenAbsenceCalendarDayGroups = (groups: AbsenceCalendarDayGroup[]): string[] => {
  const lines: string[] = [];
  for (const group of groups) {
    lines.push(formatAbsenceCalendarDayHeader(group.date));
    for (const entry of group.entries) {
      lines.push(
        formatAttendanceNoticeLine(
          entry.targetUser,
          entry.note,
          formatDayClockLabel({
            day: group.date,
            startDate: entry.startDate,
            endDate: entry.endDate,
            startTime: entry.startTime,
            endTime: entry.endTime
          })
        )
      );
    }
  }
  return lines;
};

export const formatAbsenceCalendarUserHeader = (targetUser: string): string => `*<@${targetUser}>*`;

const formatAbsenceCalendarUserPeriod = (entry: AbsenceCalendarUserEntry): string => {
  const startLabel = `${entry.startDate} (${formatJstWeekdayShort(entry.startDate)})`;
  if (entry.startDate === entry.endDate) {
    if (entry.startTime && entry.endTime) return `${startLabel} ${entry.startTime}–${entry.endTime}`;
    if (entry.startTime) return `${startLabel} ${entry.startTime}から`;
    if (entry.endTime) return `${startLabel} ${entry.endTime}まで`;
    return startLabel;
  }
  const endLabel = `${entry.endDate} (${formatJstWeekdayShort(entry.endDate)})`;
  const startPart = entry.startTime ? `${startLabel} ${entry.startTime}から` : startLabel;
  const endPart = entry.endTime ? `${endLabel} ${entry.endTime}まで` : endLabel;
  return `${startPart} 〜 ${endPart}`;
};

export const groupAbsencesByUser = (
  records: AbsenceRecord[],
  from: string,
  to: string
): AbsenceCalendarUserGroup[] => {
  const userMap = new Map<
    string,
    { firstOverlapStart: string; entries: Map<string, AbsenceCalendarUserEntry> }
  >();

  for (const record of records) {
    const overlapStart = record.startDate > from ? record.startDate : from;
    const overlapEnd = record.endDate < to ? record.endDate : to;
    if (overlapStart > overlapEnd) continue;

    let bucket = userMap.get(record.targetUser);
    if (!bucket) {
      bucket = { firstOverlapStart: overlapStart, entries: new Map() };
      userMap.set(record.targetUser, bucket);
    } else if (overlapStart < bucket.firstOverlapStart) {
      bucket.firstOverlapStart = overlapStart;
    }

    bucket.entries.set(record.itemId, {
      itemId: record.itemId,
      startDate: record.startDate,
      endDate: record.endDate,
      startTime: record.startTime,
      endTime: record.endTime,
      note: record.note
    });
  }

  return [...userMap.entries()]
    .map(([targetUser, bucket]) => ({
      targetUser,
      firstOverlapStart: bucket.firstOverlapStart,
      entries: [...bucket.entries.values()].sort(
        (left, right) =>
          left.startDate.localeCompare(right.startDate) ||
          left.endDate.localeCompare(right.endDate) ||
          (left.startTime ?? "").localeCompare(right.startTime ?? "") ||
          (left.endTime ?? "").localeCompare(right.endTime ?? "") ||
          left.itemId.localeCompare(right.itemId)
      )
    }))
    .sort(
      (left, right) =>
        left.firstOverlapStart.localeCompare(right.firstOverlapStart) ||
        left.targetUser.localeCompare(right.targetUser)
    );
};

export const flattenAbsenceCalendarUserGroups = (groups: AbsenceCalendarUserGroup[]): string[] => {
  const lines: string[] = [];
  for (const group of groups) {
    lines.push(formatAbsenceCalendarUserHeader(group.targetUser));
    for (const entry of group.entries) {
      const period = formatAbsenceCalendarUserPeriod(entry);
      const noteSuffix =
        entry.note && entry.note.length > 0 ? ` ${escapeSlackMrkdwnText(entry.note)}` : "";
      lines.push(`• ${period}${noteSuffix}`);
    }
  }
  return lines;
};
