import { sql } from "drizzle-orm";
import { check, index, pgTable, serial, integer, text, timestamp, real, boolean, pgEnum, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { tutorsTable } from "./tutors";
import { studentsTable } from "./students";
import { bookingBatchesTable } from "./booking-batches";

export const sessionStatusEnum = pgEnum("session_status", ["pending_payment", "pending_confirmation", "scheduled", "completed", "cancelled"]);

export const sessionsTable = pgTable("sessions", {
  id: serial("id").primaryKey(),
  tutorId: integer("tutor_id").notNull().references(() => tutorsTable.id),
  studentId: integer("student_id").notNull().references(() => studentsTable.id),
  subject: text("subject").notNull(),
  scheduledAt: timestamp("scheduled_at").notNull(),
  durationMinutes: integer("duration_minutes").notNull().default(60),
  status: sessionStatusEnum("status").notNull().default("pending_payment"),
  isPaid: boolean("is_paid").notNull().default(false),
  totalAmount: real("total_amount").notNull().default(0),
  reminderSent: boolean("reminder_sent").notNull().default(false),
  isCommissionFree: boolean("is_commission_free").notNull().default(false),
  availabilitySlotId: integer("availability_slot_id"),
  // Snapshot the agreed mode and buffer; later profile edits must not change an existing booking.
  lessonMode: text("lesson_mode"),
  travelBufferMinutes: integer("travel_buffer_minutes"),
  requestExpiresAt: timestamp("request_expires_at", { withTimezone: true }),
  tutorConfirmedAt: timestamp("tutor_confirmed_at", { withTimezone: true }),
  cancellationReason: text("cancellation_reason"),
  batchId: integer("batch_id").references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  batchPosition: integer("batch_position"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  check("sessions_batch_fields_check", sql`(${table.batchId} IS NULL) = (${table.batchPosition} IS NULL)`),
  check("sessions_batch_position_check", sql`${table.batchPosition} IS NULL OR ${table.batchPosition} > 0`),
  index("sessions_batch_id_idx").on(table.batchId),
  uniqueIndex("sessions_batch_position_uidx").on(table.batchId, table.batchPosition).where(sql`${table.batchId} IS NOT NULL`),
  uniqueIndex("sessions_batch_identity_uidx").on(table.id, table.batchId, table.batchPosition),
]);

export const insertSessionSchema = createInsertSchema(sessionsTable).omit({ id: true, createdAt: true });
export type InsertSession = z.infer<typeof insertSessionSchema>;
export type Session = typeof sessionsTable.$inferSelect;
