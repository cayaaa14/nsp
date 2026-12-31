import { describe, expect, test } from "bun:test";
import type { Db } from "../../db";
import { settlePayroll } from "./ewaPayrollService";

type MockRequestRow = {
  id: number;
  employee_id: number;
  period_month: string;
  status: string;
  deduction: number;
};

function createMockDb(initialRows: MockRequestRow[]) {
  const rows = initialRows.map((r) => ({ ...r }));
  const journalEntries: Array<{ id: string; reference_id: string; description: string }> = [];
  const journalLines: Array<{ journal_entry_id: string; account_id: string; debit: number; credit: number }> = [];
  let txCount = 0;
  let sawForUpdate = false;

  const db = {
    transaction: <TArgs extends unknown[], TResult>(
      cb: (...args: TArgs) => Promise<TResult> | TResult
    ) => {
      return async (...args: TArgs): Promise<TResult> => {
        txCount += 1;
        return await cb(...args);
      };
    },
    query: (q: string) => ({
      all: async (...args: unknown[]) => {
        if (q.includes("FROM withdrawal_requests") && q.includes("FOR UPDATE")) {
          sawForUpdate = true;
          const periodMonth = String(args[0]);
          return rows
            .filter(
              (r) =>
                r.period_month === periodMonth &&
                (r.status === "transferred" || r.status === "DISBURSED")
            )
            .map((r) => ({
              id: r.id,
              employee_id: r.employee_id,
              deduction: r.deduction,
            }));
        }
        return [];
      },
      get: async (...args: unknown[]) => {
        if (q.includes("COUNT(*)") && q.includes("FROM withdrawal_requests")) {
          const periodMonth = String(args[0]);
          const count = rows.filter(
            (r) =>
              r.period_month === periodMonth &&
              (r.status === "settled" || r.status === "PAID_SETTLED")
          ).length;
          return { count };
        }
        if (q.includes("code = '11102'")) {
          return { id: "acc-bank-11102" };
        }
        if (q.includes("code = '11301'")) {
          return { id: "acc-receivable-11301" };
        }
        return null;
      },
      run: async (...args: unknown[]) => {
        if (q.includes("INSERT INTO journal_entries")) {
          journalEntries.push({
            id: String(args[0]),
            description: String(args[2]),
            reference_id: String(args[3]),
          });
        } else if (q.includes("INSERT INTO journal_lines")) {
          if (q.includes("VALUES (?, ?, ?, ?, 0, ?)")) {
            journalLines.push({
              journal_entry_id: String(args[1]),
              account_id: String(args[2]),
              debit: Number(args[3]),
              credit: 0,
            });
          } else {
            journalLines.push({
              journal_entry_id: String(args[1]),
              account_id: String(args[2]),
              debit: 0,
              credit: Number(args[3]),
            });
          }
        }
      },
    }),
    run: async (q: string, args: unknown[] = []) => {
      if (q.includes("UPDATE withdrawal_requests")) {
        const ids = new Set(args.map((id) => Number(id)));
        for (const r of rows) {
          if (ids.has(r.id) && (r.status === "transferred" || r.status === "DISBURSED")) {
            r.status = "settled";
          }
        }
      }
    },
    prepare: () => {
      throw new Error("prepare not used in settlePayroll");
    },
    close: () => {},
  } as unknown as Db;

  return {
    db,
    rows,
    journalEntries,
    journalLines,
    getTxCount: () => txCount,
    getSawForUpdate: () => sawForUpdate,
  };
}

describe("settlePayroll unit behavior (#412)", () => {
  test("runs inside transaction with FOR UPDATE, settles only unsettled rows, and rejects duplicate settlement", async () => {
    const mock = createMockDb([
      // Already settled row from earlier — must NOT be included in deduction sum
      { id: 1, employee_id: 10, period_month: "2026-10", status: "settled", deduction: 500_000 },
      // Two unsettled rows for the same period
      { id: 2, employee_id: 11, period_month: "2026-10", status: "transferred", deduction: 1_025_000 },
      { id: 3, employee_id: 12, period_month: "2026-10", status: "DISBURSED", deduction: 2_050_000 },
    ]);

    const first = await settlePayroll(mock.db, "2026-10", "admin-1", undefined, "2026-10-31");
    expect(mock.getTxCount()).toBe(1);
    expect(mock.getSawForUpdate()).toBe(true);
    expect(first.settledCount).toBe(2);
    expect(first.totalSettledAmount).toBe(3_075_000);
    expect(mock.journalEntries.length).toBe(1);
    expect(mock.journalLines.length).toBe(2);
    expect(mock.journalLines[0].debit).toBe(3_075_000);
    expect(mock.journalLines[1].credit).toBe(3_075_000);

    // Second settlement for the same period must fail with 409 and NOT create another journal
    await expect(
      settlePayroll(mock.db, "2026-10", "admin-1", undefined, "2026-10-31")
    ).rejects.toThrow("sudah dilunasi seluruhnya");
    expect(mock.journalEntries.length).toBe(1);
  });

  test("rejects empty period with 400 when no EWA requests exist", async () => {
    const mock = createMockDb([]);
    await expect(
      settlePayroll(mock.db, "2026-11", "admin-1")
    ).rejects.toThrow("Tidak ada potongan EWA untuk periode 2026-11");
    expect(mock.journalEntries.length).toBe(0);
  });
});
