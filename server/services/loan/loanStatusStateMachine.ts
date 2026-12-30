export const ALLOWED_LOAN_STATUS_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  Menunggu: ["Menunggu Pencairan", "Disetujui", "Ditolak"],
  "Menunggu Pencairan": ["Disetujui", "Ditolak"],
  Disetujui: [],
  Ditolak: [],
  Lunas: [],
};

export function isAllowedLoanStatusTransition(fromStatus: string, toStatus: string): boolean {
  const allowed = ALLOWED_LOAN_STATUS_TRANSITIONS[fromStatus];
  return Array.isArray(allowed) && allowed.includes(toStatus);
}
