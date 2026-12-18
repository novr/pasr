import { describe, expect, it } from "vitest";
import type { AbsenceRecord } from "./absence";
import {
  flattenAbsenceCalendarDayGroups,
  flattenAbsenceCalendarUserGroups,
  groupAbsencesByJstDay,
  groupAbsencesByUser
} from "./absence-calendar-view";

const record = (params: {
  itemId: string;
  targetUser: string;
  startDate: string;
  endDate: string;
  note?: string;
  startTime?: string;
  endTime?: string;
}): AbsenceRecord => ({
  itemId: params.itemId,
  targetUser: params.targetUser,
  startDate: params.startDate,
  endDate: params.endDate,
  notifyChannels: ["C1"],
  notifyUsers: [],
  startTime: params.startTime,
  endTime: params.endTime,
  note: params.note
});

describe("groupAbsencesByJstDay", () => {
  it("expands multi-day absences across each overlapping day", () => {
    const groups = groupAbsencesByJstDay(
      [record({ itemId: "A1", targetUser: "U1", startDate: "2026-08-10", endDate: "2026-08-12", note: "通院" })],
      "2026-08-05",
      "2026-08-31"
    );
    expect(groups).toHaveLength(3);
    expect(groups.map((group) => group.date)).toEqual(["2026-08-10", "2026-08-11", "2026-08-12"]);
    expect(groups[0]?.entries[0]?.note).toBe("通院");
  });

  it("clips to query range and skips empty days", () => {
    const groups = groupAbsencesByJstDay(
      [record({ itemId: "A1", targetUser: "U1", startDate: "2026-08-01", endDate: "2026-08-20" })],
      "2026-08-10",
      "2026-08-12"
    );
    expect(groups.map((group) => group.date)).toEqual(["2026-08-10", "2026-08-11", "2026-08-12"]);
  });

  it("sorts entries by user then item id within a day", () => {
    const groups = groupAbsencesByJstDay(
      [
        record({ itemId: "B2", targetUser: "U2", startDate: "2026-08-10", endDate: "2026-08-10" }),
        record({ itemId: "A1", targetUser: "U1", startDate: "2026-08-10", endDate: "2026-08-10" })
      ],
      "2026-08-10",
      "2026-08-10"
    );
    expect(groups[0]?.entries.map((entry) => entry.targetUser)).toEqual(["U1", "U2"]);
  });
});

describe("flattenAbsenceCalendarDayGroups", () => {
  it("renders day headers and attendance notice lines", () => {
    const lines = flattenAbsenceCalendarDayGroups([
      {
        date: "2026-08-10",
        entries: [
          {
            itemId: "A1",
            targetUser: "U1",
            note: "通院",
            startDate: "2026-08-10",
            endDate: "2026-08-10"
          }
        ]
      }
    ]);
    expect(lines[0]).toBe("*2026-08-10 (月)*");
    expect(lines[1]).toBe("• <@U1> 通院");
  });

  it("shows the start time on the first day and the end time on the last day", () => {
    const lines = flattenAbsenceCalendarDayGroups(
      groupAbsencesByJstDay(
        [
          record({
            itemId: "A1",
            targetUser: "U1",
            startDate: "2026-10-30",
            endDate: "2026-11-02",
            note: "通院",
            startTime: "18:00",
            endTime: "13:00"
          })
        ],
        "2026-10-30",
        "2026-11-02"
      )
    );
    expect(lines[1]).toBe("• <@U1> 18:00から 通院");
    expect(lines[3]).toBe("• <@U1> 通院");
    expect(lines[lines.length - 1]).toBe("• <@U1> 13:00まで 通院");
  });
});

describe("groupAbsencesByUser", () => {
  it("groups overlapping records by user and sorts users by earliest overlap start then user id", () => {
    const groups = groupAbsencesByUser(
      [
        record({ itemId: "C2", targetUser: "UC", startDate: "2026-12-28", endDate: "2026-12-29", note: "不在" }),
        record({ itemId: "C1", targetUser: "UC", startDate: "2026-12-25", endDate: "2026-12-25", note: "不在" }),
        record({ itemId: "B1", targetUser: "UB", startDate: "2026-12-21", endDate: "2026-12-21" }),
        record({ itemId: "A1", targetUser: "UA", startDate: "2026-12-18", endDate: "2026-12-22", note: "有給" }),
        record({ itemId: "OUT", targetUser: "UZ", startDate: "2027-01-10", endDate: "2027-01-12" })
      ],
      "2026-12-21",
      "2027-01-04"
    );

    expect(groups.map((group) => group.targetUser)).toEqual(["UA", "UB", "UC"]);
    expect(groups[0]?.firstOverlapStart).toBe("2026-12-21");
    expect(groups[2]?.entries.map((entry) => entry.itemId)).toEqual(["C1", "C2"]);
  });

  it("sorts same-day entries for a user by startTime then endTime", () => {
    const groups = groupAbsencesByUser(
      [
        record({
          itemId: "A1",
          targetUser: "UA",
          startDate: "2026-12-21",
          endDate: "2026-12-21",
          startTime: "13:00",
          endTime: "16:00"
        }),
        record({
          itemId: "A2",
          targetUser: "UA",
          startDate: "2026-12-21",
          endDate: "2026-12-21",
          startTime: "09:00",
          endTime: "12:00"
        })
      ],
      "2026-12-21",
      "2026-12-21"
    );
    expect(groups[0]?.entries.map((entry) => entry.itemId)).toEqual(["A2", "A1"]);
  });
});

describe("flattenAbsenceCalendarUserGroups", () => {
  it("renders user headers and period lines with weekdays, times, and escaped notes", () => {
    const lines = flattenAbsenceCalendarUserGroups(
      groupAbsencesByUser(
        [
          record({
            itemId: "A1",
            targetUser: "UA",
            startDate: "2026-12-21",
            endDate: "2026-12-22",
            note: "有給 *年末*"
          }),
          record({
            itemId: "B1",
            targetUser: "UB",
            startDate: "2026-12-21",
            endDate: "2026-12-21",
            startTime: "13:00",
            endTime: "16:00",
            note: "午後休"
          }),
          record({
            itemId: "C1",
            targetUser: "UC",
            startDate: "2026-12-25",
            endDate: "2026-12-25"
          }),
          record({
            itemId: "C2",
            targetUser: "UC",
            startDate: "2026-12-28",
            endDate: "2026-12-29",
            startTime: "18:00",
            endTime: "13:00",
            note: "不在"
          })
        ],
        "2026-12-21",
        "2027-01-04"
      )
    );

    expect(lines).toEqual([
      "*<@UA>*",
      "• 2026-12-21 (月) 〜 2026-12-22 (火) 有給 ＊年末＊",
      "*<@UB>*",
      "• 2026-12-21 (月) 13:00–16:00 午後休",
      "*<@UC>*",
      "• 2026-12-25 (金)",
      "• 2026-12-28 (月) 18:00から 〜 2026-12-29 (火) 13:00まで 不在"
    ]);
  });

  it("formats single-sided startTime and endTime on single-day and multi-day entries", () => {
    const lines = flattenAbsenceCalendarUserGroups(
      groupAbsencesByUser(
        [
          record({
            itemId: "A1",
            targetUser: "UA",
            startDate: "2026-12-21",
            endDate: "2026-12-21",
            startTime: "14:00"
          }),
          record({
            itemId: "A2",
            targetUser: "UA",
            startDate: "2026-12-22",
            endDate: "2026-12-22",
            endTime: "11:00"
          }),
          record({
            itemId: "A3",
            targetUser: "UA",
            startDate: "2026-12-23",
            endDate: "2026-12-24",
            startTime: "15:00"
          }),
          record({
            itemId: "A4",
            targetUser: "UA",
            startDate: "2026-12-25",
            endDate: "2026-12-26",
            endTime: "12:00"
          })
        ],
        "2026-12-21",
        "2026-12-31"
      )
    );

    expect(lines).toEqual([
      "*<@UA>*",
      "• 2026-12-21 (月) 14:00から",
      "• 2026-12-22 (火) 11:00まで",
      "• 2026-12-23 (水) 15:00から 〜 2026-12-24 (木)",
      "• 2026-12-25 (金) 〜 2026-12-26 (土) 12:00まで"
    ]);
  });
});
