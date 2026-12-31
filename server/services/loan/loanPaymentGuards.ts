import type { LoanRow } from "../../db/entities";
import { ServiceError } from "../errors";

export type SchedulePaidSnapshot = {
  id: string;
  principalAmount: number;
  interestAmount: number;
  paidAmount: number;
};

export const PAYABLE_LOAN_STATUSES = new Set(["Disetujui", "Macet"]);

export function assertLoanCanAcceptPayment(
  loan: Pick<LoanRow, "status" | "deletedAt" | "earlySettledAt"> | null
): asserts loan is Pick<LoanRow, "status" | "deletedAt" | "earlySettledAt"> {
  if (!loan || loan.deletedAt) {
    throw new ServiceError("Loan not found", 404);
  }
  if (loan.earlySettledAt) {
    throw new ServiceError(
      "Pembayaran tidak dapat dicatat karena pinjaman telah dilunasi dipercepat",
      400
    );
  }
  if (!PAYABLE_LOAN_STATUSES.has(loan.status)) {
    throw new ServiceError(
      `Pembayaran hanya dapat dicatat untuk pinjaman berstatus Disetujui atau Macet (status saat ini: ${loan.status})`,
      400
    );
  }
}

export function calculatePaymentPrincipalInterestSplit(
  schedulesBefore: SchedulePaidSnapshot[],
  schedulesAfter: SchedulePaidSnapshot[],
  paymentAmount: number,
  loanPrincipal: number,
  totalLoanAmount: number
): { principalPaid: number; interestPaid: number } {
  let principalPaid = 0;
  let interestPaid = 0;

  if (schedulesBefore.length > 0) {
    const scheduleAfterMap = new Map(schedulesAfter.map((s) => [s.id, s]));
    for (const sBefore of schedulesBefore) {
      const sAfter = scheduleAfterMap.get(sBefore.id);
      if (!sAfter) continue;

      const P = Number(sBefore.principalAmount || 0);
      const I = Number(sBefore.interestAmount || 0);

      const paidBefore = Number(sBefore.paidAmount || 0);
      const paidAfter = Number(sAfter.paidAmount || 0);

      const interestBefore = Math.min(I, paidBefore);
      const principalBefore = Math.max(0, Math.min(P, paidBefore - I));

      const interestAfter = Math.min(I, paidAfter);
      const principalAfter = Math.max(0, Math.min(P, paidAfter - I));

      interestPaid += Math.max(0, interestAfter - interestBefore);
      principalPaid += Math.max(0, principalAfter - principalBefore);
    }

    if (interestPaid > paymentAmount) {
      interestPaid = paymentAmount;
      principalPaid = 0;
    } else {
      principalPaid = paymentAmount - interestPaid;
    }
  } else {
    const principalRatio = totalLoanAmount > 0 ? loanPrincipal / totalLoanAmount : 1;
    principalPaid = Math.round(paymentAmount * principalRatio);
    interestPaid = paymentAmount - principalPaid;
  }

  return { principalPaid, interestPaid };
}
