/**
 * Pure calculation logic for Koperasi business operations.
 *
 * All functions in this module are deterministic pure functions without
 * any database dependencies or side effects. They can be executed in
 * in-memory unit tests in milliseconds without requiring an active PostgreSQL instance.
 */

// ---------------------------------------------------------------------------
// 1. Loan & Interest Calculations
// ---------------------------------------------------------------------------

export interface LoanInterestResult {
  interestAmount: number;
  totalAmount: number;
  monthlyPayment: number;
}

/**
 * Calculates loan interest using annuity / declining balance formula.
 * Tenor is in months, bungaRate is annual interest rate percentage (e.g., 18 for 18%/yr).
 */
export function calculateLoanInterest(
  amount: number,
  tenor: string | number,
  bungaRate: number
): LoanInterestResult {
  const tenorMonths = Math.max(1, parseInt(String(tenor), 10) || 1);

  if (bungaRate <= 0) {
    return {
      interestAmount: 0,
      totalAmount: amount,
      monthlyPayment: Math.ceil(amount / tenorMonths),
    };
  }

  const i = bungaRate / 1200;
  const power = Math.pow(1 + i, tenorMonths);
  const monthlyPayment = (amount * (i * power)) / (power - 1);

  const roundedMonthlyPayment = Math.ceil(monthlyPayment);
  const totalAmount = roundedMonthlyPayment * tenorMonths;
  const interestAmount = totalAmount - amount;

  return {
    interestAmount,
    totalAmount,
    monthlyPayment: roundedMonthlyPayment,
  };
}

export interface AmortizationRow {
  installmentNo: number;
  principalAmount: number;
  interestAmount: number;
}

export interface AmortizationScheduleResult {
  monthlyPayment: number;
  totalAmount: number;
  interestAmount: number;
  rows: AmortizationRow[];
}

/**
 * Classical declining-balance (annuity) schedule:
 * - fixed monthly installment (principal + interest ≈ monthlyPayment)
 * - early periods: higher interest, lower principal
 * - later periods: lower interest, higher principal
 * - sum of principalAmount === original principal
 */
export function buildAmortizationSchedule(
  principal: number,
  tenor: string | number,
  annualRatePercent: number
): AmortizationScheduleResult {
  const tenorMonths = Math.max(1, parseInt(String(tenor), 10) || 1);
  const amount = Math.max(0, Math.round(Number(principal) || 0));
  const { monthlyPayment, totalAmount, interestAmount } = calculateLoanInterest(
    amount,
    tenorMonths,
    annualRatePercent
  );

  const monthlyRate = annualRatePercent > 0 ? annualRatePercent / 1200 : 0;
  let balance = amount;
  const rows: AmortizationRow[] = [];

  for (let month = 1; month <= tenorMonths; month++) {
    const interestPart =
      monthlyRate > 0 && balance > 0 ? Math.round(balance * monthlyRate) : 0;

    let principalPart: number;
    if (month === tenorMonths) {
      // Final installment clears remaining principal (handles rounding drift)
      principalPart = balance;
    } else if (monthlyRate <= 0) {
      principalPart = Math.floor(amount / tenorMonths);
    } else {
      principalPart = monthlyPayment - interestPart;
      if (principalPart < 0) principalPart = 0;
      if (principalPart > balance) principalPart = balance;
    }

    rows.push({
      installmentNo: month,
      principalAmount: principalPart,
      interestAmount: interestPart,
    });
    balance -= principalPart;
  }

  // Safety: if rounding left a residual (should be 0), fold into last principal
  if (balance !== 0 && rows.length > 0) {
    const last = rows[rows.length - 1];
    last.principalAmount += balance;
  }

  return { monthlyPayment, totalAmount, interestAmount, rows };
}

/**
 * Resolves the loan payment rounding tolerance from environment variable LOAN_PAYMENT_TOLERANCE.
 * Defaults to 100 rupiah if not set or invalid.
 */
export function getPaymentTolerance(): number {
  const val =
    typeof process !== "undefined" && process.env?.LOAN_PAYMENT_TOLERANCE
      ? process.env.LOAN_PAYMENT_TOLERANCE
      : typeof Bun !== "undefined"
        ? Bun.env?.LOAN_PAYMENT_TOLERANCE
        : undefined;
  const parsed = parseFloat(val || "100");
  return isNaN(parsed) ? 100 : Math.max(0, parsed);
}

// ---------------------------------------------------------------------------
// 2. SHU (Sisa Hasil Usaha) Calculations
// ---------------------------------------------------------------------------

export interface ShuConfigPercentages {
  cadanganPct: number;
  anggotaPct: number;
  pengurusPct: number;
  sosialPct: number;
  pembangunanPct: number;
  jasaSimpananPct: number;
  jasaPinjamanPct: number;
}

export interface ShuDistributionPools {
  anggota: number;
  cadangan: number;
  pengurus: number;
  sosial: number;
  pembangunan: number;
  totalJasaSimpananPool: number;
  totalJasaPinjamanPool: number;
}

/**
 * Computes statutory allocation pools from net SHU (SHU Netto).
 */
export function calculateShuPools(
  shuNetto: number,
  config: ShuConfigPercentages
): ShuDistributionPools {
  const net = Math.max(0, shuNetto);

  const anggota = Math.round(net * (config.anggotaPct / 100));
  const cadangan = Math.round(net * (config.cadanganPct / 100));
  const pengurus = Math.round(net * (config.pengurusPct / 100));
  const sosial = Math.round(net * (config.sosialPct / 100));
  const pembangunan = Math.round(net * (config.pembangunanPct / 100));

  const totalJasaSimpananPool = Math.round(anggota * (config.jasaSimpananPct / 100));
  const totalJasaPinjamanPool = Math.round(anggota * (config.jasaPinjamanPct / 100));

  return {
    anggota,
    cadangan,
    pengurus,
    sosial,
    pembangunan,
    totalJasaSimpananPool,
    totalJasaPinjamanPool,
  };
}

export interface MemberShuParticipation {
  memberId: string;
  name: string;
  status?: string;
  totalSavings: number;
  averageSavings: number;
  interestPaid: number;
}

export interface ShuMemberAllocationResult {
  id: string;
  name: string;
  status: string;
  totalSavings: number;
  averageSavings: number;
  savingsShare: number;
  loansShare: number;
  shu: number;
}

export interface ShuDistributionResult {
  totalPendapatan: number;
  biayaOperasional: number;
  shuNetto: number;
  distribusi: {
    anggota: number;
    cadangan: number;
    pengurus: number;
    sosial: number;
    pembangunan: number;
  };
  totalJasaSimpananPool: number;
  totalJasaPinjamanPool: number;
  alokasiAnggota: ShuMemberAllocationResult[];
}

/**
 * Pure calculation of annual SHU distribution and individual member allocations.
 * Distributes Jasa Simpanan proportionally based on time-weighted average savings (ADB),
 * and Jasa Pinjaman proportionally based on actual interest paid.
 */
export function calculateShuDistribution(
  totalPendapatan: number,
  biayaOperasional: number,
  config: ShuConfigPercentages,
  members: MemberShuParticipation[]
): ShuDistributionResult {
  const shuNetto = Math.max(0, totalPendapatan - biayaOperasional);
  const pools = calculateShuPools(shuNetto, config);

  const totalSimpananSeluruhAnggota = members.reduce(
    (sum, m) => sum + (m.averageSavings || 0),
    0
  );
  const totalBungaDibayarSeluruhAnggota = members.reduce(
    (sum, m) => sum + (m.interestPaid || 0),
    0
  );

  const alokasiAnggota: ShuMemberAllocationResult[] = members
    .map((m) => {
      const savings = m.totalSavings || 0;
      const avgSavings = m.averageSavings || 0;
      const interestPaid = m.interestPaid || 0;

      const porsiSimpanan =
        totalSimpananSeluruhAnggota > 0 ? avgSavings / totalSimpananSeluruhAnggota : 0;
      const porsiPinjaman =
        totalBungaDibayarSeluruhAnggota > 0
          ? interestPaid / totalBungaDibayarSeluruhAnggota
          : 0;

      const savingsShare = Math.round(pools.totalJasaSimpananPool * porsiSimpanan);
      const loansShare = Math.round(pools.totalJasaPinjamanPool * porsiPinjaman);

      return {
        id: m.memberId,
        name: m.name,
        status: m.status || "Aktif",
        totalSavings: savings,
        averageSavings: avgSavings,
        savingsShare,
        loansShare,
        shu: savingsShare + loansShare,
      };
    })
    .sort((a, b) => b.shu - a.shu);

  return {
    totalPendapatan,
    biayaOperasional,
    shuNetto,
    distribusi: {
      anggota: pools.anggota,
      cadangan: pools.cadangan,
      pengurus: pools.pengurus,
      sosial: pools.sosial,
      pembangunan: pools.pembangunan,
    },
    totalJasaSimpananPool: pools.totalJasaSimpananPool,
    totalJasaPinjamanPool: pools.totalJasaPinjamanPool,
    alokasiAnggota,
  };
}

// ---------------------------------------------------------------------------
// 3. EWA (Earned Wage Access) Pure Calculations
// ---------------------------------------------------------------------------

export interface EwaFeeTierItem {
  id?: string;
  minAmount: number;
  maxAmount: number | null;
  memberFee: number;
  nonMemberFee: number;
  [key: string]: any;
}

export interface EwaFeeResult<T = EwaFeeTierItem> {
  feeAmount: number;
  feePercentage: number;
  tier: T | null;
}

/**
 * Calculates EWA fee and percentage based on fee tiers without database calls.
 */
export function calculateEwaFeeFromTiers<T extends EwaFeeTierItem = EwaFeeTierItem>(
  tiers: T[],
  requestedAmount: number,
  isMember: boolean,
  fallbackMemberPct = 2.5,
  fallbackNonMemberPct = 5.0
): EwaFeeResult<T> {
  const matched = tiers.find((t) => {
    if (requestedAmount < t.minAmount) return false;
    if (t.maxAmount != null && requestedAmount > t.maxAmount) return false;
    return true;
  });

  if (matched) {
    const feeAmount = isMember ? matched.memberFee : matched.nonMemberFee;
    const feePercentage =
      requestedAmount > 0
        ? Math.round((feeAmount / requestedAmount) * 10000) / 100
        : 0;
    return { feeAmount, feePercentage, tier: matched };
  }

  const feePercentage = isMember ? fallbackMemberPct : fallbackNonMemberPct;
  const feeAmount = Math.round((requestedAmount * feePercentage) / 100);
  return { feeAmount, feePercentage, tier: null };
}

export interface EwaWithdrawalLimitResult {
  earnedAmount: number;
  maxAllowedFromSalary: number;
  effectiveLimit: number;
  availableLimit: number;
}

/**
 * Calculates prorated earned wages and remaining withdrawable limit for an EWA cycle.
 */
export function calculateEwaWithdrawalLimit(
  salary: number,
  daysElapsedInCycle: number,
  totalDaysInCycle: number,
  maxPercentSalary = 50,
  priorWithdrawals = 0,
  monthlyLoanObligation = 0
): EwaWithdrawalLimitResult {
  const safeTotalDays = Math.max(1, totalDaysInCycle);
  const safeElapsed = Math.min(safeTotalDays, Math.max(0, daysElapsedInCycle));
  const earnedAmount = Math.floor((salary * safeElapsed) / safeTotalDays);

  const maxAllowedFromSalary = Math.floor(salary * (maxPercentSalary / 100));
  const effectiveLimit = Math.min(earnedAmount, maxAllowedFromSalary);
  const availableLimit = Math.max(
    0,
    effectiveLimit - priorWithdrawals - monthlyLoanObligation
  );

  return {
    earnedAmount,
    maxAllowedFromSalary,
    effectiveLimit,
    availableLimit,
  };
}

// ---------------------------------------------------------------------------
// 5. Early Settlement (Pelunasan Dipercepat) Calculations (#343)
// ---------------------------------------------------------------------------

export interface EarlySettlementScheduleInput {
  id: string;
  installmentNo: number;
  dueDate: string;
  principalAmount: number;
  interestAmount: number;
  paidAmount?: number | null;
  lateFee?: number | null;
  status?: string | null;
}

export interface EarlySettlementDetailRow {
  scheduleId: string;
  installmentNo: number;
  dueDate: string;
  classification: "overdue" | "current" | "future" | "paid";
  remainingPrincipal: number;
  remainingInterest: number;
  payablePrincipal: number;
  payableInterest: number;
  waivedInterest: number;
  lateFee: number;
}

export interface EarlySettlementQuote {
  settlementDate: string;
  remainingPrincipal: number;
  payableInterest: number;
  lateFeeAmount: number;
  penaltyPercent: number;
  penaltyAmount: number;
  waivedInterestAmount: number;
  totalPayoffAmount: number;
  schedulesCount: number;
  overdueInstallmentsCount: number;
  futureInstallmentsCount: number;
  currentInstallmentNo?: number;
  details: EarlySettlementDetailRow[];
}

export interface ScheduleRemainingSplit {
  remainingPrincipal: number;
  remainingInterest: number;
  remainingTotal: number;
}

export interface ScheduleRemainingWithLateFee extends ScheduleRemainingSplit {
  remainingLateFee: number;
  paidLateFee: number;
  paidInterest: number;
  paidPrincipal: number;
}

/**
 * Calculates late fee for a single installment as of a reference date.
 * Returns 0 when not overdue (daysLate <= 0) or dendaPercent <= 0.
 */
export function calculateScheduleLateFee(
  principalAmount: number,
  dueDate: string | Date,
  asOfDate: string | Date,
  dendaPercent: number
): number {
  const rate = Math.max(0, Number(dendaPercent) || 0);
  if (rate <= 0) return 0;
  const dueMs = new Date(dueDate).getTime();
  const asOfMs = new Date(asOfDate).getTime();
  if (!Number.isFinite(dueMs) || !Number.isFinite(asOfMs)) return 0;
  const daysLate = Math.floor((asOfMs - dueMs) / (1000 * 60 * 60 * 24));
  if (daysLate <= 0) return 0;
  return Math.round(Math.max(0, Number(principalAmount) || 0) * (rate / 100));
}

/**
 * Splits remaining unpaid amount of a single installment schedule using the
 * unified waterfall allocation order: late fee (denda) -> interest (bunga) -> principal (pokok).
 * Guarantees remainingLateFee + remainingInterest + remainingPrincipal === remainingTotal.
 */
export function calculateScheduleRemainingWithLateFee(
  principalAmount: number,
  interestAmount: number,
  paidAmount: number,
  lateFee = 0
): ScheduleRemainingWithLateFee {
  const p = Math.max(0, Math.round(Number(principalAmount) || 0));
  const i = Math.max(0, Math.round(Number(interestAmount) || 0));
  const lf = Math.max(0, Math.round(Number(lateFee) || 0));
  const paid = Math.max(0, Math.round(Number(paidAmount) || 0));

  const paidLateFee = Math.min(lf, paid);
  const afterLateFee = Math.max(0, paid - paidLateFee);
  const paidInterest = Math.min(i, afterLateFee);
  const afterInterest = Math.max(0, afterLateFee - paidInterest);
  const paidPrincipal = Math.min(p, afterInterest);

  const remainingLateFee = Math.max(0, lf - paidLateFee);
  const remainingInterest = Math.max(0, i - paidInterest);
  const remainingPrincipal = Math.max(0, p - paidPrincipal);

  return {
    remainingLateFee,
    remainingInterest,
    remainingPrincipal,
    remainingTotal: remainingLateFee + remainingInterest + remainingPrincipal,
    paidLateFee,
    paidInterest,
    paidPrincipal,
  };
}

/**
 * Splits remaining unpaid amount of a single installment schedule into principal and interest
 * using the cooperative's interest-first allocation rule.
 * Guarantees remainingPrincipal + remainingInterest === remainingTotal.
 */
export function calculateScheduleRemainingSplit(
  principalAmount: number,
  interestAmount: number,
  paidAmount: number
): ScheduleRemainingSplit {
  const { remainingPrincipal, remainingInterest, remainingTotal } =
    calculateScheduleRemainingWithLateFee(principalAmount, interestAmount, paidAmount, 0);

  return {
    remainingPrincipal,
    remainingInterest,
    remainingTotal,
  };
}

export interface LoanAllocationScheduleInput {
  id: string;
  installmentNo: number;
  dueDate: string | Date;
  principalAmount: number;
  interestAmount: number;
  lateFee?: number | null;
}

export interface LoanAllocationPaymentInput {
  id: string;
  amount: number;
  paymentDate: string | Date;
  paymentType?: string | null;
}

export interface SimulatedScheduleState {
  id: string;
  installmentNo: number;
  dueDate: string | Date;
  principalAmount: number;
  interestAmount: number;
  lateFee: number;
  paidLateFee: number;
  paidInterest: number;
  paidPrincipal: number;
  paidAmount: number;
  status: "Paid" | "Pending";
}

export interface PaymentAllocationBreakdown {
  paymentId: string;
  lateFeePaid: number;
  interestPaid: number;
  principalPaid: number;
  unallocated: number;
}

export interface LoanAllocationSimulationResult {
  schedules: SimulatedScheduleState[];
  paymentAllocations: Map<string, PaymentAllocationBreakdown>;
  totalAssessedLateFee: number;
}

/**
 * Single source of truth for loan payment allocation across schedules and accounting journals.
 * Replays payments in chronological order using strict waterfall: denda -> bunga -> pokok.
 */
export function simulateLoanPaymentAllocations(
  schedules: LoanAllocationScheduleInput[],
  payments: LoanAllocationPaymentInput[],
  options: { dendaPercent?: number; tolerance?: number } = {}
): LoanAllocationSimulationResult {
  const dendaPercent = Math.max(0, Number(options.dendaPercent) || 0);
  const tolerance = Math.max(0, options.tolerance != null ? Number(options.tolerance) : getPaymentTolerance());

  const states: SimulatedScheduleState[] = [...schedules]
    .sort((a, b) => a.installmentNo - b.installmentNo)
    .map((s) => ({
      id: s.id,
      installmentNo: s.installmentNo,
      dueDate: s.dueDate,
      principalAmount: Math.max(0, Math.round(Number(s.principalAmount) || 0)),
      interestAmount: Math.max(0, Math.round(Number(s.interestAmount) || 0)),
      lateFee: 0,
      paidLateFee: 0,
      paidInterest: 0,
      paidPrincipal: 0,
      paidAmount: 0,
      status: "Pending",
    }));

  const paymentAllocations = new Map<string, PaymentAllocationBreakdown>();

  for (const payment of payments) {
    let remaining = Math.max(0, Number(payment.amount) || 0);
    let lateFeePaid = 0;
    let interestPaid = 0;
    let principalPaid = 0;

    for (const state of states) {
      if (remaining <= 0) break;
      if (state.status === "Paid") continue;

      const assessedLateFee =
        payment.paymentType === "payroll"
          ? state.lateFee
          : Math.max(
              state.lateFee,
              calculateScheduleLateFee(state.principalAmount, state.dueDate, payment.paymentDate, dendaPercent)
            );
      const remainingLateFee = Math.max(0, assessedLateFee - state.paidLateFee);
      const remainingInterest = Math.max(0, state.interestAmount - state.paidInterest);
      const remainingPrincipal = Math.max(0, state.principalAmount - state.paidPrincipal);
      const remainingDue = remainingLateFee + remainingInterest + remainingPrincipal;

      if (remainingDue <= 0) {
        state.lateFee = assessedLateFee;
        state.status = "Paid";
        continue;
      }

      const allocLateFee = Math.min(remaining, remainingLateFee);
      const afterLateFee = remaining - allocLateFee;
      const allocInterest = Math.min(afterLateFee, remainingInterest);
      const afterInterest = afterLateFee - allocInterest;
      const allocPrincipal = Math.min(afterInterest, remainingPrincipal);
      const applied = allocLateFee + allocInterest + allocPrincipal;

      if (applied <= 0) continue;

      state.lateFee = assessedLateFee;
      state.paidLateFee += allocLateFee;
      state.paidInterest += allocInterest;
      state.paidPrincipal += allocPrincipal;
      state.paidAmount += applied;

      const totalDue = state.principalAmount + state.interestAmount + state.lateFee;
      if (totalDue - state.paidAmount <= tolerance) {
        state.status = "Paid";
      }

      lateFeePaid += allocLateFee;
      interestPaid += allocInterest;
      principalPaid += allocPrincipal;
      remaining -= applied;
    }

    paymentAllocations.set(payment.id, {
      paymentId: payment.id,
      lateFeePaid,
      interestPaid,
      principalPaid,
      unallocated: remaining,
    });
  }

  const totalAssessedLateFee = states.reduce((sum, s) => sum + s.lateFee, 0);
  return { schedules: states, paymentAllocations, totalAssessedLateFee };
}

/**
 * Calculates the maximum payable amount for a loan as of `asOfDate`,
 * including base principal+interest plus any late fees assessed on past payments
 * or accrued on currently unpaid overdue installments.
 */
export function calculateMaxPayableLoanAmount(
  schedules: LoanAllocationScheduleInput[],
  existingPayments: LoanAllocationPaymentInput[],
  options: {
    baseTotalAmount: number;
    dendaPercent?: number;
    asOfDate: string | Date;
    tolerance?: number;
  }
): { maxPayableAmount: number; totalLateFee: number } {
  const baseTotalAmount = Math.max(0, Number(options.baseTotalAmount) || 0);
  const dendaPercent = Math.max(0, Number(options.dendaPercent) || 0);
  if (schedules.length === 0) {
    return { maxPayableAmount: baseTotalAmount, totalLateFee: 0 };
  }

  const { schedules: states } = simulateLoanPaymentAllocations(schedules, existingPayments, {
    dendaPercent,
    tolerance: options.tolerance,
  });

  let totalLateFee = 0;
  for (const state of states) {
    if (state.status === "Paid") {
      totalLateFee += state.lateFee;
    } else {
      const accrued = calculateScheduleLateFee(
        state.principalAmount,
        state.dueDate,
        options.asOfDate,
        dendaPercent
      );
      totalLateFee += Math.max(state.lateFee, accrued);
    }
  }

  return {
    maxPayableAmount: baseTotalAmount + totalLateFee,
    totalLateFee,
  };
}

/**
 * Calculates the early settlement quote for a loan.
 * Waives interest for installments after the current active period,
 * charges full interest for the current active period and any overdue periods,
 * calculates late fees for overdue installments, and applies any early settlement penalty.
 */
export function calculateEarlySettlementQuote(
  schedules: EarlySettlementScheduleInput[],
  settlementDate: string,
  options: {
    penaltyPercent?: number;
    dendaPercent?: number;
    waiveCurrentInterest?: boolean;
  } = {}
): EarlySettlementQuote {
  const penaltyPercent = Math.max(0, Number(options.penaltyPercent) || 0);
  const dendaPercent = Math.max(0, Number(options.dendaPercent) || 0);
  const waiveCurrentInterest = Boolean(options.waiveCurrentInterest);
  const toIsoDateString = (d: unknown): string => {
    if (d instanceof Date) return d.toISOString().slice(0, 10);
    return String(d || '').slice(0, 10);
  };
  const settlementDateStr = toIsoDateString(settlementDate);

  const sorted = [...schedules].sort((a, b) => a.installmentNo - b.installmentNo);

  const parsedRows = sorted.map((s) => {
    const principalAmount = Math.max(0, Math.round(Number(s.principalAmount) || 0));
    const interestAmount = Math.max(0, Math.round(Number(s.interestAmount) || 0));
    const paidAmount = Math.max(0, Math.round(Number(s.paidAmount) || 0));
    const existingLateFee = Math.max(0, Math.round(Number(s.lateFee) || 0));

    let remainingPrincipal = 0;
    let remainingInterest = 0;
    let paidLateFee = 0;

    if (s.status !== "Paid") {
      ({ remainingPrincipal, remainingInterest, paidLateFee } =
        calculateScheduleRemainingWithLateFee(
          principalAmount,
          interestAmount,
          paidAmount,
          existingLateFee
        ));
    }

    return {
      schedule: s,
      principalAmount,
      interestAmount,
      paidAmount,
      existingLateFee,
      paidLateFee,
      remainingPrincipal,
      remainingInterest,
      isFullyPaid: s.status === "Paid" || (remainingPrincipal === 0 && remainingInterest === 0),
    };
  });

  const unpaidRows = parsedRows.filter((r) => !r.isFullyPaid);

  // Find index of the first unpaid schedule with dueDate >= settlementDate
  const currentIndex = unpaidRows.findIndex((r) => toIsoDateString(r.schedule.dueDate) >= settlementDateStr);

  let totalRemainingPrincipal = 0;
  let totalPayableInterest = 0;
  let totalLateFee = 0;
  let totalWaivedInterest = 0;
  let overdueCount = 0;
  let futureCount = 0;
  let currentInstallmentNo: number | undefined;

  const details: EarlySettlementDetailRow[] = [];

  for (const r of parsedRows) {
    const rowDueDateStr = toIsoDateString(r.schedule.dueDate);
    if (r.isFullyPaid) {
      details.push({
        scheduleId: r.schedule.id,
        installmentNo: r.schedule.installmentNo,
        dueDate: rowDueDateStr,
        classification: "paid",
        remainingPrincipal: 0,
        remainingInterest: 0,
        payablePrincipal: 0,
        payableInterest: 0,
        waivedInterest: 0,
        lateFee: 0,
      });
      continue;
    }

    const unpaidIdx = unpaidRows.indexOf(r);
    let classification: "overdue" | "current" | "future" = "future";
    let lateFee = 0;
    let payableInterest = 0;
    let waivedInterest = 0;

    if (currentIndex !== -1) {
      if (unpaidIdx < currentIndex) {
        classification = "overdue";
        overdueCount++;
        payableInterest = r.remainingInterest;
        const dueDateObj = new Date(rowDueDateStr);
        const settleDateObj = new Date(settlementDateStr);
        const diffMs = settleDateObj.getTime() - dueDateObj.getTime();
        const daysLate = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
        const assessedLateFee = Math.max(
          r.existingLateFee,
          daysLate > 0 ? Math.round(r.remainingPrincipal * (dendaPercent / 100)) : 0
        );
        lateFee = Math.max(0, assessedLateFee - r.paidLateFee);
      } else if (unpaidIdx === currentIndex) {
        classification = "current";
        currentInstallmentNo = r.schedule.installmentNo;
        if (waiveCurrentInterest) {
          payableInterest = 0;
          waivedInterest = r.remainingInterest;
        } else {
          payableInterest = r.remainingInterest;
        }
      } else {
        classification = "future";
        futureCount++;
        payableInterest = 0;
        waivedInterest = r.remainingInterest;
      }
    } else {
      // All unpaid rows have dueDate < settlementDate (all overdue)
      classification = "overdue";
      overdueCount++;
      payableInterest = r.remainingInterest;
      const dueDateObj = new Date(rowDueDateStr);
      const settleDateObj = new Date(settlementDateStr);
      const diffMs = settleDateObj.getTime() - dueDateObj.getTime();
      const daysLate = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
      const assessedLateFee = Math.max(
        r.existingLateFee,
        daysLate > 0 ? Math.round(r.remainingPrincipal * (dendaPercent / 100)) : 0
      );
      lateFee = Math.max(0, assessedLateFee - r.paidLateFee);
    }

    const payablePrincipal = r.remainingPrincipal;
    totalRemainingPrincipal += payablePrincipal;
    totalPayableInterest += payableInterest;
    totalLateFee += lateFee;
    totalWaivedInterest += waivedInterest;

    details.push({
      scheduleId: r.schedule.id,
      installmentNo: r.schedule.installmentNo,
      dueDate: rowDueDateStr,
      classification,
      remainingPrincipal: r.remainingPrincipal,
      remainingInterest: r.remainingInterest,
      payablePrincipal,
      payableInterest,
      waivedInterest,
      lateFee,
    });
  }

  const penaltyAmount = Math.round(totalRemainingPrincipal * (penaltyPercent / 100));
  const totalPayoffAmount = totalRemainingPrincipal + totalPayableInterest + totalLateFee + penaltyAmount;

  return {
    settlementDate: settlementDateStr,
    remainingPrincipal: totalRemainingPrincipal,
    payableInterest: totalPayableInterest,
    lateFeeAmount: totalLateFee,
    penaltyPercent,
    penaltyAmount,
    waivedInterestAmount: totalWaivedInterest,
    totalPayoffAmount,
    schedulesCount: sorted.length,
    overdueInstallmentsCount: overdueCount,
    futureInstallmentsCount: futureCount,
    currentInstallmentNo,
    details,
  };
}

export interface UnjournaledLoanPaymentInput {
  paymentId: string;
  loanId: string;
  memberId: string;
  paymentAmount: number;
  paymentDate: string;
  loanPrincipal: number;
  loanTenor: string | number | null;
  loanInterestAmount?: number | null;
  loanTotalAmount?: number | null;
}

export interface PaidScheduleMatchInput {
  id: string;
  loanId: string;
  installmentNo: number;
  principalAmount: number;
  interestAmount: number;
  paidAt: string | null;
}

/**
 * Attributes interest paid per member for loan_payments that do not have an
 * individual `reference_type = 'loan_payment'` journal entry (for example,
 * payments settled via consolidated `loan_payroll_settlement` journals).
 *
 * Resolution order per payment:
 * 1. Exact paid schedule match on (loanId, paidAt === paymentDate) using
 *    interest-first split (`calculateScheduleRemainingSplit`).
 * 2. Loan's stored interestAmount / totalAmount ratio when available.
 * 3. Fallback to `calculateLoanInterest(principal, tenor, bungaRate)` ratio.
 */
export function attributeUnjournaledPaymentInterest(
  payments: UnjournaledLoanPaymentInput[],
  paidSchedules: PaidScheduleMatchInput[],
  bungaRate: number
): Record<string, number> {
  const toYmd = (val: string | Date | null | undefined): string => {
    if (!val) return "";
    if (val instanceof Date) return val.toISOString().slice(0, 10);
    return String(val).slice(0, 10);
  };

  const schedulesByKey = new Map<string, PaidScheduleMatchInput[]>();
  for (const s of paidSchedules) {
    const key = `${s.loanId}|${toYmd(s.paidAt)}`;
    const list = schedulesByKey.get(key) ?? [];
    list.push(s);
    schedulesByKey.set(key, list);
  }
  for (const list of schedulesByKey.values()) {
    list.sort((a, b) => a.installmentNo - b.installmentNo);
  }

  const consumedScheduleIds = new Set<string>();
  const result: Record<string, number> = {};

  for (const p of payments) {
    const pAmt = Math.max(0, Math.round(Number(p.paymentAmount) || 0));
    if (pAmt <= 0) continue;

    const key = `${p.loanId}|${toYmd(p.paymentDate)}`;
    const candidates = (schedulesByKey.get(key) ?? []).filter(
      (s) => !consumedScheduleIds.has(s.id)
    );

    let matchedSchedule: PaidScheduleMatchInput | undefined = candidates.find(
      (s) =>
        Math.round(Number(s.principalAmount || 0)) + Math.round(Number(s.interestAmount || 0)) ===
        pAmt
    );
    if (!matchedSchedule) {
      matchedSchedule = candidates.find(
        (s) =>
          Math.round(Number(s.principalAmount || 0)) + Math.round(Number(s.interestAmount || 0)) >=
          pAmt
      );
    }

    let interestPaid = 0;
    if (matchedSchedule) {
      consumedScheduleIds.add(matchedSchedule.id);
      const sp = Math.max(0, Math.round(Number(matchedSchedule.principalAmount) || 0));
      const si = Math.max(0, Math.round(Number(matchedSchedule.interestAmount) || 0));
      const alreadyPaidBefore = Math.max(0, sp + si - pAmt);
      interestPaid = calculateScheduleRemainingSplit(sp, si, alreadyPaidBefore).remainingInterest;
    } else {
      const storedTotal = Number(p.loanTotalAmount || 0);
      const storedInterest = p.loanInterestAmount != null ? Number(p.loanInterestAmount) : null;
      if (storedTotal > 0 && storedInterest != null && storedInterest >= 0) {
        interestPaid = Math.round(pAmt * (storedInterest / storedTotal));
      } else {
        const { interestAmount, totalAmount } = calculateLoanInterest(
          Number(p.loanPrincipal || 0),
          p.loanTenor ?? 0,
          bungaRate
        );
        interestPaid = totalAmount > 0 ? Math.round(pAmt * (interestAmount / totalAmount)) : 0;
      }
    }

    const mId = p.memberId || "";
    result[mId] = (result[mId] || 0) + interestPaid;
  }

  return result;
}
