import type { Migration } from "./types";

/**
 * Migration 0057: Add partial unique index on journal_entries for loan_disbursement (#411)
 *
 * Guarantees at the database level that each loan can only ever have a single
 * automatic disbursement journal entry (`reference_type = 'loan_disbursement'`).
 */
export function createAddUniqueLoanDisbursementJournalIndexMigration(db: {
  run: (q: string, args?: unknown[]) => Promise<void>;
}): Migration {
  return {
    name: "0057_add_unique_loan_disbursement_journal_index",
    async up() {
      await db.run(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_unique_loan_disbursement
        ON journal_entries (reference_type, reference_id)
        WHERE reference_type = 'loan_disbursement' AND reference_id IS NOT NULL
      `);
    },
  };
}
