import assert from "node:assert/strict";
import test from "node:test";
import { BookingError } from "./scheduling";
import { assertBatchRangeDoesNotConflict, parseBatchStart } from "./batchSchedule";

const now = new Date("2027-02-01T00:00:00.000Z");

test("batch starts require future quarter-hour times with explicit timezone", () => {
  assert.equal(parseBatchStart("2027-02-01T12:15:00+11:00", now).toISOString(), "2027-02-01T01:15:00.000Z");
  assert.throws(() => parseBatchStart("2027-02-01T12:17:00+11:00", now), BookingError);
  assert.throws(() => parseBatchStart("2027-02-01T12:15:00", now), BookingError);
  assert.throws(() => parseBatchStart("2027-01-31T12:15:00+11:00", now), BookingError);
});

test("batch slot validation rejects overlapping lessons", () => {
  const earlier = {
    scheduledAt: new Date("2027-02-03T01:00:00.000Z"),
    durationMinutes: 60,
    lessonMode: "online" as const,
    travelBufferMinutes: 0,
  };
  const later = {
    scheduledAt: new Date("2027-02-03T01:45:00.000Z"),
    durationMinutes: 60,
    lessonMode: "online" as const,
    travelBufferMinutes: 0,
  };
  assert.throws(() => assertBatchRangeDoesNotConflict(later, [earlier]), BookingError);
});

test("batch slot validation retains travel buffers around in-person lessons", () => {
  const earlier = {
    scheduledAt: new Date("2027-02-03T01:00:00.000Z"),
    durationMinutes: 60,
    lessonMode: "in_person" as const,
    travelBufferMinutes: 15,
  };
  const tooSoon = {
    scheduledAt: new Date("2027-02-03T02:10:00.000Z"),
    durationMinutes: 60,
    lessonMode: "online" as const,
    travelBufferMinutes: 0,
  };
  const safe = {
    ...tooSoon,
    scheduledAt: new Date("2027-02-03T02:15:00.000Z"),
  };
  assert.throws(() => assertBatchRangeDoesNotConflict(tooSoon, [earlier]), BookingError);
  assert.doesNotThrow(() => assertBatchRangeDoesNotConflict(safe, [earlier]));
});
