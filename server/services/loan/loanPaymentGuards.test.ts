import { describe, expect, test } from "bun:test";
import { ServiceError } from "../errors";
import {
  assertLoanCanAcceptPayment,
  calculatePaymentPrincipalInterestSplit,
} from "./loanPaymentGuards";

describe("loanPaymentGuards (#413)", () => {
  describe("assertLoanCanAcceptPayment", () => {
    test("allows active Disetujui and Macet loans", () => {
      expect(() =>
        assertLoanCanAcceptPayment({ status: "Disetujui", deletedAt: null, earlySettledAt: null })
      ).not.toThrow();
      expect(() =>
        assertLoanCanAcceptPayment({ status: "Macet", deletedAt: null, earlySettledAt: null })
      ).not.toThrow();
    });

    test("rejects missing or soft-deleted loans with 404", () => {
      expect(() => assertLoanCanAcceptPayment(null)).toThrow(ServiceError);
      try {
        assertLoanCanAcceptPayment({
          status: "Disetujui",
          deletedAt: "2026-01-01T00:00:00.000Z",
          earlySettledAt: null,
        });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ServiceError);
        expect((err as ServiceError).status).toBe(404);
      }
    });

    test("rejects early-settled loans with 400", () => {
      try {
        assertLoanCanAcceptPayment({
          status: "Disetujui",
          deletedAt: null,
          earlySettledAt: "2026-02-01T00:00:00.000Z",
        });
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(ServiceError);
        expect((err as ServiceError).status).toBe(400);
        expect((err as ServiceError).message).toContain("dilunasi dipercepat");
      }
    });

    test.each(["Menunggu", "Menunggu Pencairan", "Ditolak", "Lunas"])(
      "rejects non-active loan status %s with 400",
      (status) => {
        try {
          assertLoanCanAcceptPayment({ status, deletedAt: null, earlySettledAt: null });
          expect.unreachable("should have thrown");
        } catch (err) {
          expect(err).toBeInstanceOf(ServiceError);
          expect((err as ServiceError).status).toBe(400);
          expect((err as ServiceError).message).toContain(status);
        }
      }
    );
  });

  describe("calculatePaymentPrincipalInterestSplit", () => {
    test("allocates interest first then principal across schedule snapshots", () => {
      const before = [
        { id: "s1", principalAmount: 80_000, interestAmount: 20_000, paidAmount: 0 },
        { id: "s2", principalAmount: 82_000, interestAmount: 18_000, paidAmount: 0 },
      ];
      const after = [
        { id: "s1", principalAmount: 80_000, interestAmount: 20_000, paidAmount: 100_000 },
        { id: "s2", principalAmount: 82_000, interestAmount: 18_000, paidAmount: 50_000 },
      ];

      const split = calculatePaymentPrincipalInterestSplit(before, after, 150_000, 162_000, 200_000);
      expect(split.interestPaid).toBe(38_000);
      expect(split.principalPaid).toBe(112_000);
      expect(split.principalPaid + split.interestPaid).toBe(150_000);
    });

    test("clamps split cleanly so principal + interest always equals paymentAmount", () => {
      const before = [
        { id: "s1", principalAmount: 50_000, interestAmount: 80_000, paidAmount: 0 },
      ];
      const after = [
        { id: "s1", principalAmount: 50_000, interestAmount: 80_000, paidAmount: 80_000 },
      ];

      const split = calculatePaymentPrincipalInterestSplit(before, after, 60_000, 50_000, 130_000);
      expect(split.interestPaid).toBe(60_000);
      expect(split.principalPaid).toBe(0);
      expect(split.principalPaid + split.interestPaid).toBe(60_000);
    });

    test("falls back to principal ratio when no schedules exist", () => {
      const split = calculatePaymentPrincipalInterestSplit([], [], 110_000, 1_000_000, 1_100_000);
      expect(split.principalPaid).toBe(100_000);
      expect(split.interestPaid).toBe(10_000);
      expect(split.principalPaid + split.interestPaid).toBe(110_000);
    });
  });
});
