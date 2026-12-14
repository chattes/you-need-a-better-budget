// Type and sign check (VERIFY_c1 item 4). A row's type must agree with its sign. Used when the AI
// reply is read (paired = true, so card payments are left to the pairing step) and again at commit.
// Changing a type never flips the amount. It only changes the type, and writes the reason to warnings.

export interface TypeCheck {
  type: string;
  /** Plain reason, starts with a code. Null when nothing changed. */
  warning: string | null;
  /** True when the row must be looked at by the user before it is trusted. */
  needsReview: boolean;
}

export function reconcileType(amountCents: number, type: string, flags: readonly string[], paired: boolean): TypeCheck {
  if (flags.includes('credit_card_payment')) {
    if (paired) return { type: 'transfer', warning: null, needsReview: false };
    return {
      type: 'transfer',
      warning: 'card_payment_unpaired: A card payment with no matching transfer. Check it on Review.',
      needsReview: true,
    };
  }
  if (type === 'transfer' || amountCents === 0) return { type, warning: null, needsReview: false };

  if (amountCents < 0 && type === 'income') {
    return { type: 'expense', warning: 'type_sign_mismatch: A negative amount was marked as income. Set to expense.', needsReview: false };
  }
  if (amountCents < 0 && (type === 'refund' || type === 'reimbursement')) {
    // GUESS: a negative refund or reimbursement is contradictory, so it is treated as expense and checked by the user.
    return {
      type: 'expense',
      warning: `type_sign_mismatch: A negative amount was marked as ${type}. Set to expense. Check it on Review.`,
      needsReview: true,
    };
  }
  if (amountCents > 0 && type === 'expense') {
    if (flags.includes('refund')) {
      return { type: 'refund', warning: 'type_sign_mismatch: A positive amount was marked as expense and flagged refund. Set to refund.', needsReview: false };
    }
    return { type: 'income', warning: 'type_sign_mismatch: A positive amount was marked as expense. Set to income.', needsReview: false };
  }
  return { type, warning: null, needsReview: false };
}

/** Returns the same proposal with the check applied: type, one warning per code, and review flag (never cleared here). */
export function applyTypeCheck<P extends { type: string; flags: string[]; warnings?: string[]; needs_review?: boolean }>(
  proposal: P,
  amountCents: number,
  paired: boolean,
): P {
  const check = reconcileType(amountCents, proposal.type, proposal.flags, paired);
  const next = { ...proposal, type: check.type } as P;
  if (check.warning) {
    const code = check.warning.split(':')[0]!;
    next.warnings = [...(proposal.warnings ?? []).filter((w) => w.split(':')[0] !== code), check.warning];
  }
  if (check.needsReview) next.needs_review = true;
  return next;
}
