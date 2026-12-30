import { describe, expect, test } from "bun:test";
import {
  ALLOWED_LOAN_STATUS_TRANSITIONS,
  isAllowedLoanStatusTransition,
} from "./loanStatusStateMachine";

describe("Loan status state machine (#411)", () => {
  test("allows valid forward workflow transitions", () => {
    expect(isAllowedLoanStatusTransition("Menunggu", "Menunggu Pencairan")).toBe(true);
    expect(isAllowedLoanStatusTransition("Menunggu", "Disetujui")).toBe(true);
    expect(isAllowedLoanStatusTransition("Menunggu", "Ditolak")).toBe(true);
    expect(isAllowedLoanStatusTransition("Menunggu Pencairan", "Disetujui")).toBe(true);
    expect(isAllowedLoanStatusTransition("Menunggu Pencairan", "Ditolak")).toBe(true);
  });

  test("rejects duplicate approval, backward transitions, and direct Lunas transitions", () => {
    // Duplicate approval / double-click
    expect(isAllowedLoanStatusTransition("Disetujui", "Disetujui")).toBe(false);
    // Reversing or altering disbursed loans via updateLoanStatus
    expect(isAllowedLoanStatusTransition("Disetujui", "Ditolak")).toBe(false);
    expect(isAllowedLoanStatusTransition("Disetujui", "Menunggu")).toBe(false);
    expect(isAllowedLoanStatusTransition("Disetujui", "Menunggu Pencairan")).toBe(false);
    expect(isAllowedLoanStatusTransition("Disetujui", "Lunas")).toBe(false);
    // Direct Lunas without payment
    expect(isAllowedLoanStatusTransition("Menunggu", "Lunas")).toBe(false);
    expect(isAllowedLoanStatusTransition("Menunggu Pencairan", "Lunas")).toBe(false);
    // Terminal states Ditolak and Lunas cannot transition anywhere
    for (const target of ["Menunggu", "Menunggu Pencairan", "Disetujui", "Ditolak", "Lunas"]) {
      expect(isAllowedLoanStatusTransition("Ditolak", target)).toBe(false);
      expect(isAllowedLoanStatusTransition("Lunas", target)).toBe(false);
    }
    // Unknown statuses
    expect(isAllowedLoanStatusTransition("Unknown", "Disetujui")).toBe(false);
    expect(isAllowedLoanStatusTransition("Menunggu", "Unknown")).toBe(false);
  });

  test("defines explicit empty transition lists for terminal states", () => {
    expect(ALLOWED_LOAN_STATUS_TRANSITIONS.Disetujui).toEqual([]);
    expect(ALLOWED_LOAN_STATUS_TRANSITIONS.Ditolak).toEqual([]);
    expect(ALLOWED_LOAN_STATUS_TRANSITIONS.Lunas).toEqual([]);
  });
});
