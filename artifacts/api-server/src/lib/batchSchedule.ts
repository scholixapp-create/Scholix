import { BookingError, conflicts, isFutureBookingStart, type BookingRange } from "./scheduling";

export function parseBatchStart(scheduledAt: string, now = new Date()) {
  const start = new Date(scheduledAt);
  if (!/Z$|[+-]\d{2}:\d{2}$/.test(scheduledAt)
    || Number.isNaN(start.getTime())
    || start.getUTCSeconds() !== 0
    || start.getUTCMilliseconds() !== 0
    || start.getUTCMinutes() % 15 !== 0
    || !isFutureBookingStart(start, now)) {
    throw new BookingError("Every lesson must have a future quarter-hour start with an explicit timezone", 400);
  }
  return start;
}

export function assertBatchRangeDoesNotConflict(range: BookingRange, reserved: BookingRange[]) {
  if (reserved.some((existing) => conflicts(range, existing))) {
    throw new BookingError("Lessons in the batch overlap or leave too little travel time. No lessons were reserved.", 409);
  }
}
