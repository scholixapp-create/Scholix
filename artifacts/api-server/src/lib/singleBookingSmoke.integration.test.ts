import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  db, usersTable, tutorsTable, studentsTable, sessionsTable, availabilityTable,
  paymentsTable, invoicesTable, notificationsTable, pool,
} from "@workspace/db";
import { issueAccessToken } from "./authTokens";
import { dayOfWeek, localDate, zonedInstant } from "./scheduling";

test("existing single-session request and simulated payment still work", {
  skip: process.env.RUN_SINGLE_BOOKING_SMOKE !== "1",
}, async (t) => {
  assert.notEqual(process.env.NODE_ENV, "production");
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl);
  assert.doesNotMatch(new URL(databaseUrl).hostname, /railway|rlwy\.net/i);

  const suffix = randomUUID().slice(0, 10);
  const userIds: number[] = [];
  const tutorIds: number[] = [];
  const studentIds: number[] = [];
  try {
    const schema = await pool.query(`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='users' AND column_name='signup_intent'
      ) AS current
    `);
    if (!schema.rows[0]?.current) {
      t.skip("Replit development database is missing an earlier signup migration; no test records were created");
      return;
    }

    const makeUser = async (role: "parent" | "tutor") => {
      const [user] = await db.insert(usersTable).values({
        email: `single-smoke-${suffix}-${role}@example.test`,
        passwordHash: "synthetic-no-login",
        firstName: "Single smoke",
        lastName: role,
        role,
        parentApproved: role === "parent",
        emailNotificationsEnabled: false,
      }).returning();
      userIds.push(user.id);
      return { ...user, token: await issueAccessToken(user.id) };
    };

    const parent = await makeUser("parent");
    const tutorUser = await makeUser("tutor");
    const [student] = await db.insert(studentsTable).values({
      parentId: parent.id,
      firstName: "Single smoke student",
      address: "10 Example Street, Melbourne VIC 3000",
    }).returning();
    studentIds.push(student.id);

    const [tutor] = await db.insert(tutorsTable).values({
      userId: tutorUser.id,
      isApproved: true,
      verificationStatus: "verified",
      subjects: ["Mathematics"],
      hourlyRate: 60,
      teachingMode: "online",
      travelBufferMinutes: 0,
      sessionDurations: "[60]",
    }).returning();
    tutorIds.push(tutor.id);

    let date = localDate(new Date(Date.now() + 14 * 86_400_000));
    while (dayOfWeek(date) !== 0) {
      const next = new Date(`${date}T12:00:00.000Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      date = localDate(next);
    }
    await db.insert(availabilityTable).values({
      tutorId: tutor.id,
      dayOfWeek: dayOfWeek(date),
      startTime: "16:00",
      endTime: "18:00",
      timezone: "Australia/Melbourne",
    });

    const start = zonedInstant(date, "16:00");
    assert.ok(start);
    const response = await fetch("http://localhost:80/api/sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${parent.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tutorId: tutor.id,
        studentId: student.id,
        subject: "Mathematics",
        scheduledAt: start.toISOString(),
        durationMinutes: 60,
        lessonMode: "online",
      }),
    });
    const booking = await response.json() as { id?: number; status?: string; batchId?: number | null };
    assert.equal(response.status, 201);
    assert.equal(booking.status, "pending_payment");
    assert.equal(booking.batchId ?? null, null);
    assert.ok(booking.id);

    const paymentResponse = await fetch("http://localhost:80/api/payments/simulate", {
      method: "POST",
      headers: { Authorization: `Bearer ${parent.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: booking.id }),
    });
    assert.equal(paymentResponse.status, 200);
    const [stored] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, booking.id));
    assert.equal(stored?.batchId ?? null, null);
    assert.equal(stored?.status, "pending_confirmation");
  } finally {
    if (tutorIds.length) {
      const sessionRows = await db.select({ id: sessionsTable.id }).from(sessionsTable)
        .where(inArray(sessionsTable.tutorId, tutorIds));
      const sessionIds = sessionRows.map((row) => row.id);
      if (sessionIds.length) {
        await db.delete(invoicesTable).where(inArray(invoicesTable.sessionId, sessionIds));
        await db.delete(paymentsTable).where(inArray(paymentsTable.sessionId, sessionIds));
        await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
      }
      await db.delete(availabilityTable).where(inArray(availabilityTable.tutorId, tutorIds));
    }
    if (studentIds.length) await db.delete(studentsTable).where(inArray(studentsTable.id, studentIds));
    if (tutorIds.length) await db.delete(tutorsTable).where(inArray(tutorsTable.id, tutorIds));
    if (userIds.length) {
      await db.delete(notificationsTable).where(inArray(notificationsTable.userId, userIds));
      await db.delete(usersTable).where(inArray(usersTable.id, userIds));
    }
    await pool.end();
  }
});
