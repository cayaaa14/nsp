import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { signTestToken as sign } from "../__tests__/helpers/testAuth";
import server from "../index";
import { secretKey } from "../middleware";
import db from "../db";

describe("POST /api/v1/ewa/payroll/settle idempotency & atomicity (#412)", () => {
  const suffix = Date.now().toString().slice(-6);
  const testPeriod = "2097-08";
  let adminToken: string;
  let employeeId1: number | string;
  let employeeId2: number | string;
  const createdRequestIds: Array<number | string> = [];

  beforeAll(async () => {
    adminToken = await sign(
      {
        sub: `admin-ewa-settle-${suffix}`,
        name: "Admin EWA Settle",
        role: "admin",
        email: `adm_ewa_settle_${suffix}@example.com`,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      secretKey
    );

    const emp1 = await db
      .query(
        `INSERT INTO employees (
          employer_id, name, email, nik, nip, department, position, base_salary,
          status, bank_name, bank_account_number, bank_account_holder
        ) VALUES (
          1, ?, ?, ?, ?, 'IT', 'Staff', 8000000,
          'active', 'Bank Mandiri', '1122334455', ?
        ) RETURNING id`
      )
      .get<{ id: number | string }>(
        `Karyawan Settle A ${suffix}`,
        `emp_settle_a_${suffix}@example.com`,
        `320101${suffix}0001`,
        `NIP-STA-${suffix}`,
        `Karyawan Settle A ${suffix}`
      );
    employeeId1 = emp1!.id;

    const emp2 = await db
      .query(
        `INSERT INTO employees (
          employer_id, name, email, nik, nip, department, position, base_salary,
          status, bank_name, bank_account_number, bank_account_holder
        ) VALUES (
          1, ?, ?, ?, ?, 'Finance', 'Staff', 9000000,
          'active', 'Bank Mandiri', '5544332211', ?
        ) RETURNING id`
      )
      .get<{ id: number | string }>(
        `Karyawan Settle B ${suffix}`,
        `emp_settle_b_${suffix}@example.com`,
        `320101${suffix}0002`,
        `NIP-STB-${suffix}`,
        `Karyawan Settle B ${suffix}`
      );
    employeeId2 = emp2!.id;

    // 1. Already-settled request (must NOT be double-counted in settlement journal)
    const rSettled = await db
      .query(
        `INSERT INTO withdrawal_requests (
          employer_id, employee_id, amount, status, period_month, pay_period_start, pay_period_end,
          fee, fee_percentage, destination_bank_name, destination_account_number, destination_account_holder,
          transferred_at, settled_at, total_payroll_deduction
        ) VALUES (
          1, ?, 500000, 'settled', ?, '2097-08-01', '2097-08-31',
          15000, 3.0, 'Bank Mandiri', '1122334455', 'Karyawan Settle A',
          '2097-08-05 10:00:00', '2097-08-10 10:00:00', 515000
        ) RETURNING id`
      )
      .get<{ id: number | string }>(employeeId1, testPeriod);
    createdRequestIds.push(rSettled!.id);

    // 2. Unsettled request (transferred) — 1.000.000 + 25.000 fee = 1.025.000
    const rUnsettled = await db
      .query(
        `INSERT INTO withdrawal_requests (
          employer_id, employee_id, amount, status, period_month, pay_period_start, pay_period_end,
          fee, fee_percentage, destination_bank_name, destination_account_number, destination_account_holder,
          transferred_at, total_payroll_deduction
        ) VALUES (
          1, ?, 1000000, 'transferred', ?, '2097-08-01', '2097-08-31',
          25000, 2.5, 'Bank Mandiri', '5544332211', 'Karyawan Settle B',
          '2097-08-12 10:00:00', 1025000
        ) RETURNING id`
      )
      .get<{ id: number | string }>(employeeId2, testPeriod);
    createdRequestIds.push(rUnsettled!.id);
  });

  afterAll(async () => {
    const journals = await db
      .query(
        `SELECT id FROM journal_entries WHERE reference_type = 'ewa_payroll_settlement' AND reference_id = ?`
      )
      .all<{ id: string }>(testPeriod);
    for (const j of journals) {
      await db.run(`DELETE FROM journal_lines WHERE journal_entry_id = ?`, [j.id]);
      await db.run(`DELETE FROM journal_entries WHERE id = ?`, [j.id]);
    }
    for (const reqId of createdRequestIds) {
      await db.run(`DELETE FROM withdrawal_requests WHERE id = ?`, [reqId]);
    }
    await db.run(`DELETE FROM audit_logs WHERE actor = ?`, [`adm_ewa_settle_${suffix}@example.com`]);
    if (employeeId1) await db.run(`DELETE FROM employees WHERE id = ?`, [employeeId1]);
    if (employeeId2) await db.run(`DELETE FROM employees WHERE id = ?`, [employeeId2]);
  });

  test("settling the same period twice only books unsettled rows once and creates a single journal", async () => {
    // First settlement: should book ONLY the unsettled request (1.025.000), excluding already-settled 515.000
    const res1 = await server.fetch(
      new Request("http://localhost/api/v1/ewa/payroll/settle", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          periodMonth: testPeriod,
          transactionDate: "2097-08-31",
        }),
      })
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      success: boolean;
      data: { settledCount: number; totalSettledAmount: number };
    };
    expect(body1.success).toBe(true);
    expect(body1.data.settledCount).toBe(1);
    expect(body1.data.totalSettledAmount).toBe(1_025_000);

    // Verify exactly 1 journal entry exists for this period with balanced 1.025.000 lines
    const journalsAfterFirst = await db
      .query(
        `SELECT id FROM journal_entries WHERE reference_type = 'ewa_payroll_settlement' AND reference_id = ?`
      )
      .all<{ id: string }>(testPeriod);
    expect(journalsAfterFirst.length).toBe(1);

    const lines = await db
      .query(`SELECT debit, credit FROM journal_lines WHERE journal_entry_id = ?`)
      .all<{ debit: number | string; credit: number | string }>(journalsAfterFirst[0].id);
    const totalDebit = lines.reduce((sum, l) => sum + Number(l.debit || 0), 0);
    const totalCredit = lines.reduce((sum, l) => sum + Number(l.credit || 0), 0);
    expect(totalDebit).toBe(1_025_000);
    expect(totalCredit).toBe(1_025_000);

    // Second settlement for the same period must be rejected (409) and NOT create a second journal
    const res2 = await server.fetch(
      new Request("http://localhost/api/v1/ewa/payroll/settle", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          periodMonth: testPeriod,
          transactionDate: "2097-08-31",
        }),
      })
    );
    expect(res2.status).toBe(409);
    const body2 = (await res2.json()) as { success: boolean; message: string };
    expect(body2.success).toBe(false);
    expect(body2.message).toContain("sudah dilunasi");

    const journalsAfterSecond = await db
      .query(
        `SELECT id FROM journal_entries WHERE reference_type = 'ewa_payroll_settlement' AND reference_id = ?`
      )
      .all<{ id: string }>(testPeriod);
    expect(journalsAfterSecond.length).toBe(1);
  });
});
