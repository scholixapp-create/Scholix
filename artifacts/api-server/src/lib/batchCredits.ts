import { desc, eq } from "drizzle-orm";
import { db, parentCreditLedgerTable, usersTable } from "@workspace/db";
import { calculateCreditBalance } from "./batchPhase4Policy";
import { BookingError } from "./scheduling";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Actor = { id: number; role: string };

export async function lockParentCreditAccountInTx(tx: Tx, parentUserId: number, now = new Date()) {
  // Serialize all credit reads and writes for this parent account to prevent concurrent double-spending.
  const [parent] = await tx
    .select({ id: usersTable.id, role: usersTable.role })
    .from(usersTable)
    .where(eq(usersTable.id, parentUserId))
    .for("update");
  if (!parent || parent.role !== "parent") {
    throw new BookingError("Parent account not found for credit ledger operation", 404);
  }
  const entries = await tx
    .select({
      entryType: parentCreditLedgerTable.entryType,
      amountCents: parentCreditLedgerTable.amountCents,
      expiresAt: parentCreditLedgerTable.expiresAt,
    })
    .from(parentCreditLedgerTable)
    .where(eq(parentCreditLedgerTable.parentUserId, parentUserId));
  return calculateCreditBalance(entries, now);
}

export async function reserveParentCreditsInTx(tx: Tx, params: {
  parentUserId: number;
  batchId: number;
  amountCents: number;
  actorUserId: number;
  reason: string;
  idempotencyKey: string;
  currency?: string;
}) {
  if (params.amountCents <= 0) return;
  const balance = await lockParentCreditAccountInTx(tx, params.parentUserId);
  if (balance.availableCents < params.amountCents) {
    throw new BookingError("Insufficient available parent credits for this booking", 409);
  }
  await tx.insert(parentCreditLedgerTable).values({
    parentUserId: params.parentUserId,
    batchId: params.batchId,
    entryType: "reserved",
    amountCents: -params.amountCents,
    currency: params.currency ?? "AUD",
    reason: params.reason,
    actorUserId: params.actorUserId,
    expiresAt: null,
    idempotencyKey: params.idempotencyKey,
  });
}

export async function releaseParentCreditReservationInTx(tx: Tx, params: {
  parentUserId: number;
  batchId: number;
  amountCents: number;
  actorUserId: number | null;
  reason: string;
  idempotencyKey: string;
  currency?: string;
}) {
  if (params.amountCents <= 0) return;
  await tx.insert(parentCreditLedgerTable).values({
    parentUserId: params.parentUserId,
    batchId: params.batchId,
    entryType: "reservation_released",
    amountCents: params.amountCents,
    currency: params.currency ?? "AUD",
    reason: params.reason,
    actorUserId: params.actorUserId,
    expiresAt: null,
    idempotencyKey: params.idempotencyKey,
  });
}

export async function redeemParentCreditsInTx(tx: Tx, params: {
  parentUserId: number;
  batchId: number;
  paymentId: number | null;
  reservedCents: number;
  directCents: number;
  actorUserId: number;
  reason: string;
  idempotencyKeyPrefix: string;
  currency?: string;
}) {
  const currency = params.currency ?? "AUD";
  if (params.reservedCents > 0) {
    await tx.insert(parentCreditLedgerTable).values([
      {
        parentUserId: params.parentUserId,
        batchId: params.batchId,
        paymentId: params.paymentId,
        entryType: "reservation_released",
        amountCents: params.reservedCents,
        currency,
        reason: "Credit reservation converted to redemption on batch confirmation",
        actorUserId: params.actorUserId,
        expiresAt: null,
        idempotencyKey: `${params.idempotencyKeyPrefix}-release`,
      },
      {
        parentUserId: params.parentUserId,
        batchId: params.batchId,
        paymentId: params.paymentId,
        entryType: "redeemed",
        amountCents: -params.reservedCents,
        currency,
        reason: params.reason,
        actorUserId: params.actorUserId,
        expiresAt: null,
        idempotencyKey: `${params.idempotencyKeyPrefix}-redeem`,
      },
    ]);
    return;
  }

  if (params.directCents > 0) {
    const balance = await lockParentCreditAccountInTx(tx, params.parentUserId);
    if (balance.availableCents < params.directCents) {
      throw new BookingError("Insufficient available parent credits to confirm this batch", 409);
    }
    await tx.insert(parentCreditLedgerTable).values({
      parentUserId: params.parentUserId,
      batchId: params.batchId,
      paymentId: params.paymentId,
      entryType: "redeemed",
      amountCents: -params.directCents,
      currency,
      reason: params.reason,
      actorUserId: params.actorUserId,
      expiresAt: null,
      idempotencyKey: `${params.idempotencyKeyPrefix}-direct-redeem`,
    });
  }
}

export async function recordParentCreditEntryInTx(tx: Tx, params: {
  parentUserId: number;
  batchId?: number | null;
  sessionId?: number | null;
  paymentId?: number | null;
  entryType: "issued" | "restored" | "admin_adjustment";
  amountCents: number;
  actorUserId: number | null;
  reason: string;
  idempotencyKey: string;
  currency?: string;
}) {
  if (params.amountCents === 0) {
    throw new BookingError("Credit adjustment amount must be non-zero", 400);
  }
  if ((params.entryType === "issued" || params.entryType === "restored") && params.amountCents < 0) {
    throw new BookingError("Issued or restored credit amounts must be positive", 400);
  }
  const [entry] = await tx.insert(parentCreditLedgerTable).values({
    parentUserId: params.parentUserId,
    batchId: params.batchId ?? null,
    sessionId: params.sessionId ?? null,
    paymentId: params.paymentId ?? null,
    entryType: params.entryType,
    amountCents: params.amountCents,
    currency: params.currency ?? "AUD",
    reason: params.reason,
    actorUserId: params.actorUserId,
    expiresAt: null,
    idempotencyKey: params.idempotencyKey,
  }).returning();
  return entry;
}

export async function getParentCreditsSummary(actor: Actor) {
  if (actor.role !== "parent") {
    throw new BookingError("Only parents can view their own credit balance", 403);
  }
  const rows = await db
    .select()
    .from(parentCreditLedgerTable)
    .where(eq(parentCreditLedgerTable.parentUserId, actor.id))
    .orderBy(desc(parentCreditLedgerTable.createdAt), desc(parentCreditLedgerTable.id));
  const balance = calculateCreditBalance(rows);
  return {
    availableCents: balance.availableCents,
    reservedCents: balance.reservedCents,
    currency: "AUD",
    entries: rows.map((row) => ({
      id: row.id,
      entryType: row.entryType as "issued" | "reserved" | "reservation_released" | "redeemed" | "restored" | "admin_adjustment",
      amountCents: row.amountCents,
      currency: row.currency,
      reason: row.reason ?? null,
      batchId: row.batchId ?? null,
      sessionId: row.sessionId ?? null,
      paymentId: row.paymentId ?? null,
      actorUserId: row.actorUserId ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}
