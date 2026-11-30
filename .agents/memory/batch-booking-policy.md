---
name: Scholix batch-booking policy
description: User-approved product, payment, cancellation, and rollout rules for batch booking.
---

- A batch contains at least two lessons for one parent, student, and tutor. Initial decisions apply to the complete batch. Parents and tutors may counter-propose a complete revised schedule; parents must explicitly accept price changes.
- Keep proposal versions immutable. After a batch is confirmed, each lesson is managed and cancelled independently.
- Until a separate Stripe test-mode phase, payments remain simulated. One authorization/payment record covers the batch; capture follows mutual agreement. A batch is not confirmed until capture is verified.
- Store new monetary values as integer cents. Keep financial snapshots and credit/earnings ledgers append-only, reconstruct balances from ledger entries, and use compensating adjustments instead of editing history.
- Two-lesson batches have no automatic discount. Batches of three or more discount half the tutor's ordinary commission rate, funded by Scholix; tutor earnings do not decrease. Commission-exempt tutors receive no batch discount.
- For batch lessons, a parent cancellation at least 24 hours ahead creates account credit for the full amount paid for that lesson. A later cancellation or no-show creates no credit and pays the tutor their normal share. Tutor cancellation refunds the affected lesson. Apply outcomes per lesson.
- Normal single-session cancellation rules remain unchanged. Preserve statutory rights and admin-approved exceptions.
- Parents remain account holders and payment decision-makers; students cannot book, pay, accept paid offers, or cancel.

**Why:** the user supplied this as the source of truth for the sequential batch-booking implementation.

**How to apply:** implement only the assigned phase, preserve single-session behavior, and stop before the next phase. Never enable live payments in a batch phase.
