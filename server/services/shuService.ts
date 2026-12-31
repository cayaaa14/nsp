import db, { type Db } from '../db'
import type { ShuCloseRow, ShuAllocationRow, InterestPaymentRow, MemberRow, SettingRow } from '../db/entities'
import { calculateLoanInterest } from './loanService'
import { ServiceError } from './errors'
import {
  attributeUnjournaledPaymentInterest,
  calculateShuDistribution,
  type PaidScheduleMatchInput,
  type UnjournaledLoanPaymentInput,
} from '../lib/calculations'

/**
 * Get SHU configuration from settings table.
 * Returns default values if settings not found.
 */
export interface MemberSavingsStats {
  memberId: string;
  name: string;
  status: string;
  totalSavings: number;
  averageSavings: number;
}

/**
 * Calculates the time-weighted Average Daily Balance (ADB) of savings
 * for all members throughout the specified fiscal year.
 */
export async function calculateMemberAverageSavings(
  year: string,
  includeInactive: boolean = true
): Promise<Record<string, MemberSavingsStats>> {
  const yearNum = parseInt(year, 10);
  const _isLeap = (yearNum % 4 === 0 && yearNum % 100 !== 0) || (yearNum % 400 === 0);

  const startOfYearISO = `${year}-01-01T00:00:00.000Z`;
  const endOfYearISO = `${year}-12-31T23:59:59.999Z`;
  const startOfYearMs = Date.parse(startOfYearISO);
  const endOfYearMs = Date.parse(endOfYearISO);
  const totalYearMs = endOfYearMs - startOfYearMs + 1;

  // 1. Fetch members (exclude soft-deleted)
  let memberQuery = "SELECT id, name, status, joinDate, totalSavings FROM members WHERE deletedAt IS NULL";
  if (!includeInactive) {
    memberQuery += " AND status = 'Aktif'";
  }
  const members = await db.query(memberQuery).all<Pick<MemberRow, "id" | "name" | "status" | "joinDate" | "totalSavings">>();

  if (members.length === 0) return {};

  // 2. Fetch the latest balance before startOfYear for each member
  const priorTxs = await db.query(`
    SELECT DISTINCT ON (memberId)
      memberId, balanceAfter
    FROM transactions
    WHERE createdAt < ?
    ORDER BY memberId, seq DESC
  `).all<{ memberId: string; balanceAfter: number | string }>(startOfYearISO);

  const priorBalanceMap: Record<string, number> = {};
  for (const pt of priorTxs) {
    priorBalanceMap[pt.memberId] = Number(pt.balanceAfter || 0);
  }

  // 3. Fetch all transactions within the year
  const yearTxs = await db.query(`
    SELECT memberId, balanceBefore, balanceAfter, createdAt, seq
    FROM transactions
    WHERE createdAt >= ? AND createdAt <= ?
    ORDER BY memberId, seq ASC
  `).all<{
    memberId: string;
    balanceBefore: number | string;
    balanceAfter: number | string;
    createdAt: string;
    seq: number | string;
  }>(startOfYearISO, endOfYearISO);

  const txsByMember: Record<string, Array<{ balanceBefore: number; balanceAfter: number; createdAtMs: number }>> = {};
  for (const tx of yearTxs) {
    const mId = tx.memberId;
    if (!txsByMember[mId]) txsByMember[mId] = [];
    txsByMember[mId].push({
      balanceBefore: Number(tx.balanceBefore || 0),
      balanceAfter: Number(tx.balanceAfter || 0),
      createdAtMs: Date.parse(tx.createdAt),
    });
  }

  const result: Record<string, MemberSavingsStats> = {};

  for (const m of members) {
    const mId = m.id;
    const currentSavings = Number(m.totalSavings || 0);
    const memberTxs = txsByMember[mId] || [];

    // If member has no transactions recorded in this year or prior
    if (memberTxs.length === 0) {
      const joinMs = m.joinDate ? Date.parse(m.joinDate) : startOfYearMs;
      if (isNaN(joinMs) || joinMs <= startOfYearMs) {
        result[mId] = {
          memberId: mId,
          name: m.name,
          status: m.status || 'Aktif',
          totalSavings: currentSavings,
          averageSavings: currentSavings,
        };
        continue;
      }
      if (joinMs > endOfYearMs) {
        result[mId] = {
          memberId: mId,
          name: m.name,
          status: m.status || 'Aktif',
          totalSavings: currentSavings,
          averageSavings: 0,
        };
        continue;
      }
      const duration = Math.max(0, endOfYearMs - joinMs + 1);
      const avgSavings = Math.max(0, Math.round((currentSavings * duration) / totalYearMs));
      result[mId] = {
        memberId: mId,
        name: m.name,
        status: m.status || 'Aktif',
        totalSavings: currentSavings,
        averageSavings: avgSavings,
      };
      continue;
    }

    // Determine starting balance on Jan 1
    let initialBalance = 0;
    if (priorBalanceMap[mId] !== undefined) {
      initialBalance = priorBalanceMap[mId];
    } else {
      const joinMs = m.joinDate ? Date.parse(m.joinDate) : startOfYearMs;
      if (joinMs <= startOfYearMs) {
        initialBalance = memberTxs[0].balanceBefore;
      } else {
        initialBalance = 0;
      }
    }

    // Time-weighted integration
    let runningBalance = initialBalance;
    let lastTime = startOfYearMs;
    let weightedSum = 0;

    for (const tx of memberTxs) {
      const txTime = Math.max(startOfYearMs, Math.min(endOfYearMs, tx.createdAtMs));
      const duration = Math.max(0, txTime - lastTime);
      weightedSum += runningBalance * duration;
      runningBalance = tx.balanceAfter;
      lastTime = txTime;
    }

    const remainingDuration = Math.max(0, endOfYearMs - lastTime + 1);
    weightedSum += runningBalance * remainingDuration;

    const avgSavings = Math.max(0, Math.round(weightedSum / totalYearMs));

    result[mId] = {
      memberId: mId,
      name: m.name,
      status: m.status || 'Aktif',
      totalSavings: currentSavings,
      averageSavings: avgSavings,
    };
  }

  return result;
}

/**
 * Get SHU configuration from settings table.
 * Returns default values if settings not found.
 */
export async function getShuConfig() {
  const settings = await db.query("SELECT key, value FROM settings").all<SettingRow>();
  const configMap = Object.fromEntries(settings.map(s => [s.key, s.value]));

  return {
    cadanganPct: parseFloat(configMap['shu_cadangan_pct'] || '25'),
    anggotaPct: parseFloat(configMap['shu_anggota_pct'] || '40'),
    pengurusPct: parseFloat(configMap['shu_pengurus_pct'] || '20'),
    sosialPct: parseFloat(configMap['shu_sosial_pct'] || '10'),
    pembangunanPct: parseFloat(configMap['shu_pembangunan_pct'] || '5'),
    jasaSimpananPct: parseFloat(configMap['shu_jasa_simpanan_pct'] || '50'),
    jasaPinjamanPct: parseFloat(configMap['shu_jasa_pinjaman_pct'] || '50'),
    includeInactiveMembers: configMap['shu_include_inactive_members'] !== 'false',
  };
}

export interface CalculateSHUOptions {
  mode?: 'realization' | 'projection';
}

/**
 * Calculate SHU (Sisa Hasil Usaha) for a given year.
 * If the year is already closed (locked), returns historical data from shu_closes table.
 * Otherwise, calculates dynamically:
 *   - mode 'realization' (default): based on actual interest paid YTD
 *   - mode 'projection': adds projected interest from active loan schedules due until year-end
 */
export async function calculateSHU(year: string, options?: CalculateSHUOptions) {
  const currentCalendarYear = new Date().getFullYear();
  const isPastYear = parseInt(year, 10) < currentCalendarYear;
  const mode = isPastYear ? 'realization' : (options?.mode || 'realization');
  const config = await getShuConfig();

  // 1. Check if this year is already closed (locked)
  const isClosed = await db.query("SELECT * FROM shu_closes WHERE year = ?").get<ShuCloseRow>(year);
  if (isClosed) {
    // Return historical data from locked period
    const allocations = await db.query(`
      SELECT sma.*, m.name, m.totalsavings, m.status
      FROM shu_member_allocations sma
      JOIN members m ON sma.memberId = m.id
      WHERE sma.year = ?
      ORDER BY sma.totalSHU DESC
    `).all<ShuAllocationRow & { status?: string; averageSavings?: number | string }>(year);

    const closedPendapatan = Number(isClosed.pendapatan);
    return {
      year,
      mode: 'realization' as const,
      isClosed: true,
      closedAt: isClosed.closedAt,
      closedBy: isClosed.closedBy,
      pendapatan: closedPendapatan,
      realizedPendapatan: closedPendapatan,
      projectedPendapatan: 0,
      biayaOperasional: Number(isClosed.biayaOperasional),
      shuNetto: Number(isClosed.shuNetto),
      distribusi: typeof isClosed.distribusi === 'string' ? JSON.parse(isClosed.distribusi as string) : isClosed.distribusi,
      alokasiAnggota: allocations.map(a => ({
        id: a.memberId,
        name: a.name,
        status: a.status || 'Aktif',
        totalSavings: Number(a.totalSavings || 0),
        averageSavings: Number(a.averageSavings ?? a.totalSavings ?? 0),
        savingsShare: Number(a.savingsShare || 0),
        loansShare: Number(a.loansShare || 0),
        shu: Number(a.totalSHU || 0)
      })),
      config
    };
  }

  // 2. If not closed, calculate dynamically
  let totalRealizedPendapatan = 0;
  const memberInterestPaid: Record<string, number> = {};

  // Query actual realized revenue from general ledger (accounts of type 'REVENUE')
  const revenueRow = await db.query(`
    SELECT 
      COALESCE(SUM(jl.credit - jl.debit), 0) as total,
      COUNT(jl.id) as count
    FROM journal_lines jl
    JOIN accounts a ON jl.account_id = a.id
    JOIN journal_entries je ON jl.journal_entry_id = je.id
    WHERE a.type = 'REVENUE' AND TO_CHAR(je.transaction_date, 'YYYY') = ?
  `).get<{ total: number | string; count: number | string }>(year);

  const hasJournalRevenue = Number(revenueRow?.count || 0) > 0;

  if (hasJournalRevenue) {
    totalRealizedPendapatan = Math.max(0, Math.round(Number(revenueRow?.total || 0)));

    // 2a. Realized interest per member from direct loan_payment journal entries (Akun 41101)
    const memberInterestRows = await db.query(`
      SELECT 
        l.memberId,
        SUM(jl.credit - jl.debit) as "interestPaid"
      FROM journal_lines jl
      JOIN accounts a ON jl.account_id = a.id
      JOIN journal_entries je ON jl.journal_entry_id = je.id
      JOIN loan_payments lp ON je.reference_id = lp.id AND je.reference_type = 'loan_payment'
      JOIN loans l ON lp.loanId = l.id
      WHERE a.code = '41101'
        AND TO_CHAR(je.transaction_date, 'YYYY') = ?
        AND NOT EXISTS (
          SELECT 1 FROM journal_entries r
          WHERE r.reference_type = 'reversal_of'
            AND r.reference_id = je.id::text
        )
      GROUP BY l.memberId
    `).all<{ memberId: string; interestPaid: number | string }>(year);

    let attributedInterestTotal = 0;
    for (const r of memberInterestRows) {
      const amt = Math.round(Number(r.interestPaid || 0));
      const mId = r.memberId || '';
      memberInterestPaid[mId] = (memberInterestPaid[mId] || 0) + amt;
      attributedInterestTotal += amt;
    }

    // 2b. Attribute interest for loan_payments settled without an individual loan_payment journal
    //     (e.g., consolidated loan_payroll_settlement entries) so payroll borrowers receive SHU jasa pinjaman
    const unjournaledPayments = await db.query(`
      SELECT
        lp.id as "paymentId",
        lp.loanId as "loanId",
        l.memberId as "memberId",
        lp.amount as "paymentAmount",
        lp.paymentDate::text as "paymentDate",
        l.amount as "loanPrincipal",
        l.tenor as "loanTenor",
        l.interestAmount as "loanInterestAmount",
        l.totalAmount as "loanTotalAmount"
      FROM loan_payments lp
      JOIN loans l ON lp.loanId = l.id
      WHERE l.deletedAt IS NULL
        AND TO_CHAR(lp.paymentDate::timestamp, 'YYYY') = ?
        AND NOT EXISTS (
          SELECT 1 FROM journal_entries je
          WHERE je.reference_type = 'loan_payment'
            AND je.reference_id = lp.id
            AND NOT EXISTS (
              SELECT 1 FROM journal_entries r
              WHERE r.reference_type = 'reversal_of'
                AND r.reference_id = je.id::text
            )
        )
      ORDER BY lp.paymentDate ASC, lp.id ASC
    `).all<UnjournaledLoanPaymentInput>(year);

    if (unjournaledPayments.length > 0) {
      const bungaSetting = await db.query("SELECT value FROM settings WHERE key = 'bungaPinjaman'").get<{ value: string }>();
      const bungaRate = parseFloat(bungaSetting?.value || '1.5');

      const loanIds = Array.from(new Set(unjournaledPayments.map((p) => p.loanId)));
      const placeholders = loanIds.map(() => '?').join(',');
      const paidSchedules = await db.query(`
        SELECT
          ls.id as "id",
          ls.loanId as "loanId",
          ls.installmentNo as "installmentNo",
          COALESCE(ls.principalAmount, 0) as "principalAmount",
          COALESCE(ls.interestAmount, 0) as "interestAmount",
          ls.paidAt::text as "paidAt"
        FROM loan_schedules ls
        WHERE ls.loanId IN (${placeholders})
          AND ls.status = 'Paid'
          AND ls.paidAt IS NOT NULL
          AND TO_CHAR(ls.paidAt::timestamp, 'YYYY') = ?
        ORDER BY ls.installmentNo ASC
      `).all<PaidScheduleMatchInput>(...loanIds, year);

      const payrollInterestMap = attributeUnjournaledPaymentInterest(
        unjournaledPayments,
        paidSchedules,
        bungaRate
      );

      for (const [mId, amt] of Object.entries(payrollInterestMap)) {
        memberInterestPaid[mId] = (memberInterestPaid[mId] || 0) + amt;
        attributedInterestTotal += amt;
      }
    }

    if (attributedInterestTotal > totalRealizedPendapatan) {
      totalRealizedPendapatan = attributedInterestTotal;
    }
  } else {
    // Fallback: calculate dynamically from loan payments and settings if no revenue journals exist
    const bungaSetting = await db.query("SELECT value FROM settings WHERE key = 'bungaPinjaman'").get<{ value: string }>();
    const bungaRate = parseFloat(bungaSetting?.value || '1.5');

    const payments = await db.query(`
      SELECT lp.amount as paymentAmount, l.amount as principalAmount, l.tenor, l.memberId
      FROM loan_payments lp
      JOIN loans l ON lp.loanId = l.id
      WHERE TO_CHAR(lp.paymentDate::timestamp, 'YYYY') = ?
    `).all<InterestPaymentRow>(year);

    for (const p of payments) {
      const pAmt = Number(p.paymentAmount || 0);
      const princAmt = Number(p.principalAmount || 0);
      const mId = p.memberId || '';

      const { interestAmount, totalAmount } = calculateLoanInterest(princAmt, p.tenor ?? 0, bungaRate);
      const interestPaid = totalAmount > 0 ? Math.round(pAmt * (interestAmount / totalAmount)) : 0;

      totalRealizedPendapatan += interestPaid;
      memberInterestPaid[mId] = (memberInterestPaid[mId] || 0) + interestPaid;
    }
  }

  let totalProjectedInterest = 0;

  if (mode === 'projection') {
    // Pending installments for active loans due from today onwards within the target year
    const projectedRows = await db.query(`
      SELECT 
        l.memberId,
        SUM(ls.interestAmount) as "projectedInterest"
      FROM loan_schedules ls
      JOIN loans l ON ls.loanId = l.id
      WHERE l.status IN ('Disetujui', 'Macet') AND l.deletedAt IS NULL
        AND ls.status = 'Pending'
        AND ls.dueDate >= CURRENT_DATE
        AND TO_CHAR(ls.dueDate, 'YYYY') = ?
      GROUP BY l.memberId
    `).all<{ memberId: string; projectedInterest: number | string }>(year);

    for (const pr of projectedRows) {
      const pInterest = Math.round(Number(pr.projectedInterest || 0));
      const mId = pr.memberId || '';
      totalProjectedInterest += pInterest;
      memberInterestPaid[mId] = (memberInterestPaid[mId] || 0) + pInterest;
    }
  }

  const totalPendapatan = totalRealizedPendapatan + totalProjectedInterest;

  // Calculate operating cost:
  // 1. Manual override from settings if set (e.g. from closing or manual input)
  // 2. Otherwise query actual recorded expenses from general ledger (accounts of type 'EXPENSE')
  // 3. Fallback to default 20% of revenue if no expense journals exist
  const biayaOpsSetting = await db.query("SELECT value FROM settings WHERE key = ?").get<{ value: string }>(`biaya_operasional_${year}`);

  let biayaOperasional: number;
  if (biayaOpsSetting) {
    biayaOperasional = Math.round(parseFloat(biayaOpsSetting.value));
  } else {
    const expenseRow = await db.query(`
      SELECT 
        COALESCE(SUM(jl.debit - jl.credit), 0) as total,
        COUNT(jl.id) as count
      FROM journal_lines jl
      JOIN accounts a ON jl.account_id = a.id
      JOIN journal_entries je ON jl.journal_entry_id = je.id
      WHERE a.type = 'EXPENSE' AND TO_CHAR(je.transaction_date, 'YYYY') = ?
    `).get<{ total: number | string; count: number | string }>(year);

    const hasJournalExpenses = Number(expenseRow?.count || 0) > 0;
    if (hasJournalExpenses) {
      biayaOperasional = Math.max(0, Math.round(Number(expenseRow?.total || 0)));
    } else {
      biayaOperasional = Math.round(totalPendapatan * 0.2);
    }
  }

  // Get all members with their time-weighted average savings (ADB)
  const memberSavingsMap = await calculateMemberAverageSavings(year, config.includeInactiveMembers);
  const eligibleMembers = Object.values(memberSavingsMap);

  const memberParticipation = eligibleMembers.map((m) => ({
    memberId: m.memberId,
    name: m.name,
    status: m.status,
    totalSavings: m.totalSavings,
    averageSavings: m.averageSavings,
    interestPaid: memberInterestPaid[m.memberId] || 0,
  }));

  const calcResult = calculateShuDistribution(
    totalPendapatan,
    biayaOperasional,
    config,
    memberParticipation
  );

  return {
    year,
    mode,
    isClosed: false,
    pendapatan: totalPendapatan,
    realizedPendapatan: totalRealizedPendapatan,
    projectedPendapatan: totalProjectedInterest,
    biayaOperasional,
    shuNetto: calcResult.shuNetto,
    distribusi: calcResult.distribusi,
    alokasiAnggota: calcResult.alokasiAnggota,
    config
  };
}

export async function saveShuConfig(
  database: Db,
  updates: Record<string, string>
): Promise<void> {
  await database.transaction(async () => {
    for (const [k, v] of Object.entries(updates)) {
      await database.run(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
        [k, v]
      );
    }
  })();
}

export async function closeShuPeriod(
  database: Db,
  year: string,
  userEmail: string,
  biayaOperasional?: number
): Promise<{ pendapatan: number; shuNetto: number }> {
  const check = await database.query("SELECT 1 FROM shu_closes WHERE year = ?").get(year);
  if (check) {
    throw new ServiceError(`Tahun ${year} sudah ditutup`, 409);
  }

  if (biayaOperasional !== undefined) {
    await database.run(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [`biaya_operasional_${year}`, biayaOperasional.toString()]
    );
  }

  const result = await calculateSHU(year, { mode: "realization" });

  await database.transaction(async () => {
    await database.run(
      `
      INSERT INTO shu_closes (year, pendapatan, biayaOperasional, shuNetto, distribusi, closedBy)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      [
        year,
        result.pendapatan,
        result.biayaOperasional,
        result.shuNetto,
        JSON.stringify(result.distribusi),
        userEmail,
      ]
    );

    for (const a of result.alokasiAnggota) {
      await database.run(
        `
        INSERT INTO shu_member_allocations (year, memberId, savingsShare, loansShare, totalSHU, averageSavings)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
        [year, a.id, a.savingsShare, a.loansShare, a.shu, a.averageSavings ?? a.totalSavings]
      );
    }
  })();

  return { pendapatan: result.pendapatan, shuNetto: result.shuNetto };
}

export async function reopenShuPeriod(
  database: Db,
  year: string
): Promise<{ year: string; pendapatan: number; shuNetto: number } | null> {
  const check = await database.query("SELECT 1 FROM shu_closes WHERE year = ?").get(year);
  if (!check) {
    throw new ServiceError(`Tahun ${year} belum ditutup`, 400);
  }

  const beforeClose = await database
    .query("SELECT year, pendapatan, shuNetto FROM shu_closes WHERE year = ?")
    .get<{ year: string; pendapatan: number; shuNetto: number }>(year);

  await database.transaction(async () => {
    await database.run("DELETE FROM shu_member_allocations WHERE year = ?", [year]);
    await database.run("DELETE FROM shu_closes WHERE year = ?", [year]);
  })();

  return beforeClose;
}
