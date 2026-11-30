---
name: Scholix batch-booking policy
description: User-approved product, payment, cancellation, and bulk-pricing rules for batch booking.
---

- A batch contains at least two lessons for one parent, student, and tutor. Initial decisions apply to the complete batch. Parents and tutors may counter-propose a complete revised schedule; parents must explicitly accept price changes.
- Keep proposal versions immutable. After a batch is confirmed, each lesson is managed and cancelled independently.
- Until a separate Stripe test-mode phase, payments remain simulated. One authorization/payment record covers the batch; capture follows mutual agreement. A batch is not confirmed until capture is verified.
- Store new monetary values as integer cents. Keep financial snapshots and credit/earnings ledgers append-only, reconstruct balances from ledger entries, and use compensating adjustments instead of editing history.
- Bulk pricing applies only to batches of four or more. Tutors set the lower bulk price; each lesson must save the parent at least $5 versus the ordinary price for that duration. Batches of two or three get no bulk discount. For eligible batches, halve commission only when existing rules say commission is due; preserve all existing exemptions and do not also apply the old commission-funded parent discount.
- Snapshot ordinary price, bulk price, parent savings, normal and effective commission rates, commission tier, and exemption status per lesson. Round commission to the nearest cent and assign the remainder to tutor earnings so the allocations equal the bulk price.
- For batch lessons, a parent cancellation at least 24 hours ahead creates account credit for the full amount paid for that lesson. A later cancellation or no-show creates no credit and pays the tutor their normal share. Tutor cancellation refunds the affected lesson. Apply outcomes per lesson.
- Normal single-session cancellation rules remain unchanged. Preserve statutory rights and admin-approved exceptions.
- Parents remain account holders and payment decision-makers; students cannot book, pay, accept paid offers, or cancel.

**Why:** the user supplied the sequential batch-booking policy and later replaced its earlier bulk-discount model.

**How to apply:** implement only the assigned phase, preserve single-session behavior, and stop before the next phase. Never enable live payments in a batch phase.
