import type { Session } from "@workspace/api-client-react";
import { Link } from "wouter";
import { format } from "date-fns";
import { MapPin, Video } from "lucide-react";
import { BOOKING_TIME_ZONE } from "@/lib/bookingRequests";
import { buildDayTimeline, calendarDateKey } from "@/lib/calendarTimeline";
import { SessionModeLocation, SessionParentContact } from "@/components/tutor/SessionContext";

const HOUR_HEIGHT = 60;
const WEEK_MIN_WIDTH = 54 + 7 * 128;

const TIME_PARTS = new Intl.DateTimeFormat("en-AU", {
  timeZone: BOOKING_TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
});

type AvailabilityWindow = {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
};

type UnavailablePeriod = {
  startDate: string;
  endDate: string;
};

type AvailabilityOverride = {
  date: string;
  startTime: string;
  endTime: string;
};

function sessionMinute(iso: string) {
  const parts = TIME_PARTS.formatToParts(new Date(iso));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "0";
  let hour = Number(value("hour"));
  if (hour === 12 && parts.find((part) => part.type === "dayPeriod")?.value.toLowerCase() === "am") hour = 0;
  if (hour !== 12 && parts.find((part) => part.type === "dayPeriod")?.value.toLowerCase() === "pm") hour += 12;
  return hour * 60 + Number(value("minute"));
}

function formatMinute(minute: number) {
  return new Intl.DateTimeFormat("en-AU", { hour: "numeric", minute: "2-digit" })
    .format(new Date(2000, 0, 1, Math.floor(minute / 60), minute % 60));
}

function timeOfDay(value: string) {
  const [hour = "0", minute = "0"] = value.split(":");
  return Number(hour) * 60 + Number(minute);
}

function mondayFirstWeekday(date: Date) {
  return (date.getDay() + 6) % 7;
}

function unavailableOnDate(dateKey: string, periods: UnavailablePeriod[]) {
  return periods.some((period) => dateKey >= period.startDate && dateKey <= period.endDate);
}

function statusClasses(session: Session) {
  if (session.status === "pending_confirmation" || session.status === "pending_payment") {
    return "border-amber-500/30 bg-amber-50 text-amber-950";
  }
  if (session.status === "completed") return "border-border bg-muted text-muted-foreground";
  return "border-primary/25 bg-primary/10 text-primary";
}

export default function WeeklyTutorCalendarView({
  days,
  sessions,
  availability,
  availabilityOverrides,
  unavailablePeriods,
  selectedDate,
  onSelectDate,
}: {
  days: Date[];
  sessions: Session[];
  availability: AvailabilityWindow[];
  availabilityOverrides: AvailabilityOverride[];
  unavailablePeriods: UnavailablePeriod[];
  selectedDate: Date;
  onSelectDate: (date: Date) => void;
}) {
  const dayData = days.map((date) => {
    const key = calendarDateKey(date);
    const dateOverrides = availabilityOverrides.filter((window) => window.date === key);
    const windows = unavailableOnDate(key, unavailablePeriods)
      ? []
      : dateOverrides.length
        ? dateOverrides.map((window) => ({
            dayOfWeek: mondayFirstWeekday(date),
            startTime: window.startTime,
            endTime: window.endTime,
          }))
        : availability.filter((window) => window.dayOfWeek === mondayFirstWeekday(date));
    return {
      date,
      key,
      windows,
      unavailable: unavailableOnDate(key, unavailablePeriods),
      blocks: buildDayTimeline(sessions, key),
    };
  });

  const earliestMinute = Math.min(
    7 * 60,
    ...dayData.flatMap(({ windows, blocks }) => [
      ...windows.map((window) => timeOfDay(window.startTime)),
      ...blocks.map((block) => block.startMinute),
    ]),
  );
  const latestMinute = Math.max(
    21 * 60,
    ...dayData.flatMap(({ windows, blocks }) => [
      ...windows.map((window) => timeOfDay(window.endTime)),
      ...blocks.map((block) => block.startMinute + block.durationMinutes),
    ]),
  );
  const startHour = Math.max(0, Math.floor(earliestMinute / 60));
  const endHour = Math.min(24, Math.ceil(latestMinute / 60));
  const hourCount = Math.max(1, endHour - startHour);
  const totalHeight = hourCount * HOUR_HEIGHT;
  const hours = Array.from({ length: hourCount + 1 }, (_, index) => startHour + index);
  const selectedKey = calendarDateKey(selectedDate);
  const selectedDay = dayData.find((day) => day.key === selectedKey) ?? dayData[0];

  return (
    <div className="min-w-0" data-testid="calendar-week-view">
      <div className="space-y-4 md:hidden" data-testid="calendar-week-mobile">
        <div className="grid grid-cols-7 gap-1" role="group" aria-label="Choose a day in this week">
          {dayData.map(({ date, key, unavailable, blocks }) => {
            const isSelected = key === selectedKey;
            return (
              <button
                key={key}
                type="button"
                onClick={() => onSelectDate(date)}
                aria-label={`Select ${format(date, "EEEE d MMMM")}${blocks.some((block) => block.kind === "session") ? ", has lessons" : ""}${unavailable ? ", unavailable" : ""}`}
                aria-pressed={isSelected}
                className={`flex min-h-14 min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl border px-0.5 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                  isSelected
                    ? "border-primary bg-primary text-primary-foreground"
                    : unavailable
                      ? "border-destructive/20 bg-destructive/[0.04] text-foreground hover:bg-destructive/10"
                      : "border-border bg-card text-foreground hover:bg-muted"
                }`}
                data-testid={`button-week-mobile-day-${key}`}
              >
                <span className={`text-[10px] font-semibold uppercase ${isSelected ? "text-primary-foreground/80" : "text-muted-foreground"}`}>
                  {format(date, "EEE")}
                </span>
                <span className="text-sm font-bold">{format(date, "d")}</span>
                {blocks.some((block) => block.kind === "session") && (
                  <span className={`h-1 w-1 rounded-full ${isSelected ? "bg-primary-foreground" : "bg-primary"}`} aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>

        {selectedDay && (
          <section className="space-y-3" aria-label={`Schedule for ${format(selectedDay.date, "EEEE d MMMM")}`} data-testid="calendar-week-mobile-day">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-semibold text-foreground">{format(selectedDay.date, "EEEE d MMMM")}</h3>
                <p className="mt-0.5 text-[11px] text-muted-foreground">Times shown in Melbourne time</p>
              </div>
              {selectedDay.unavailable && (
                <span className="rounded-full bg-destructive/10 px-2.5 py-1 text-[10px] font-semibold text-destructive">
                  Unavailable
                </span>
              )}
            </div>

            <div className="rounded-xl border border-border bg-card p-3">
              <p className="mb-2 text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Availability</p>
              {selectedDay.unavailable ? (
                <p className="text-xs text-destructive">No availability while this date is blocked.</p>
              ) : selectedDay.windows.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {selectedDay.windows.map((window, index) => (
                    <span
                      key={`${window.startTime}-${window.endTime}-${index}`}
                      className="rounded-lg border border-accent/20 bg-accent/5 px-2.5 py-1.5 text-xs font-medium text-foreground"
                      data-testid={`calendar-week-mobile-window-${index}`}
                    >
                      {formatMinute(timeOfDay(window.startTime))}–{formatMinute(timeOfDay(window.endTime))}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">No availability window for this date.</p>
              )}
            </div>

            <div className="space-y-2">
              <p className="px-0.5 text-[10px] font-bold uppercase tracking-wide text-muted-foreground">Schedule</p>
              {selectedDay.blocks.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-card/60 px-3 py-4 text-center text-xs text-muted-foreground">
                  No lessons or travel blocks on this day.
                </div>
              ) : selectedDay.blocks.map((block) => {
                const startLabel = formatMinute(block.startMinute);
                const endLabel = formatMinute(block.startMinute + block.durationMinutes);
                if (block.kind === "travel") {
                  return (
                    <div
                      key={block.id}
                      className="flex items-center gap-3 rounded-xl border border-dashed border-amber-600/35 bg-amber-50 px-3 py-2.5 text-amber-950"
                      data-testid={`calendar-week-mobile-travel-${block.fromSession.id}-${block.toSession.id}`}
                    >
                      <MapPin size={15} className="shrink-0" aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-semibold">Protected travel time</p>
                        <p className="mt-0.5 text-[11px]">{startLabel}–{endLabel} · {block.durationMinutes} min</p>
                      </div>
                    </div>
                  );
                }

                const session = block.session;
                const pending = session.status === "pending_confirmation" || session.status === "pending_payment";
                const complete = session.status === "completed";
                return (
                  <article
                    key={block.id}
                    className={`rounded-xl border p-3 ${
                      pending
                        ? "border-amber-500/25 bg-amber-50 text-amber-950"
                        : complete
                          ? "border-border bg-muted/50 text-foreground"
                          : "border-primary/20 bg-primary/5 text-foreground"
                    }`}
                    data-testid={`calendar-week-mobile-session-${session.id}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="min-w-0 break-words text-sm font-semibold">{session.subject}</p>
                      <span className="shrink-0 rounded-full bg-background/80 px-2 py-0.5 text-[10px] font-semibold">
                        {pending ? "Pending" : complete ? "Complete" : "Booked"}
                      </span>
                    </div>
                    {session.studentName && (
                      <Link
                        href={`/tutor/students?student=${session.studentId}`}
                        className="mt-1 block truncate text-xs text-muted-foreground hover:text-primary hover:underline"
                        data-testid={`link-week-mobile-student-${session.studentId}`}
                      >
                        {session.studentName}
                      </Link>
                    )}
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                      <span className="font-medium">{startLabel}–{endLabel}</span>
                      <span>{block.durationMinutes} min</span>
                    </div>
                    <div className="mt-2">
                      <SessionModeLocation
                        sessionId={session.id}
                        studentId={session.studentId}
                        studentName={session.studentName ?? "Student"}
                        lessonMode={session.lessonMode ?? null}
                        locationAddress={session.locationAddress}
                        status={session.status}
                      />
                    </div>
                    <div className="mt-2">
                      <SessionParentContact
                        parentId={session.parentId}
                        studentId={session.studentId}
                        parentName={session.parentName}
                        parentEmail={session.parentEmail}
                        parentPhone={session.parentPhone}
                      />
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        )}
      </div>
      <div className="hidden md:block">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
          <span>Blocks use Melbourne time. Travel shows the protected buffer, not live traffic.</span>
        </div>
        <div className="overflow-x-auto rounded-xl border border-border" role="region" aria-label="Weekly tutor schedule">
          <div style={{ minWidth: WEEK_MIN_WIDTH }}>
          <div className="grid grid-cols-[54px_repeat(7,minmax(128px,1fr))] border-b border-border bg-muted/25">
            <div aria-hidden="true" />
            {dayData.map(({ date, key, unavailable, blocks }) => (
              <button
                key={key}
                type="button"
                onClick={() => onSelectDate(date)}
                aria-label={`Select ${format(date, "EEEE d MMMM")}${blocks.some((block) => block.kind === "session") ? ", has lessons" : ""}${unavailable ? ", unavailable" : ""}`}
                aria-pressed={key === selectedKey}
                className={`min-w-0 border-l border-border px-2 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${
                  key === selectedKey ? "bg-primary/5" : ""
                }`}
                data-testid={`button-week-day-${key}`}
              >
                <span className="block text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{format(date, "EEE")}</span>
                <span className="mt-0.5 flex items-center justify-between gap-1 text-sm font-semibold text-foreground">
                  {format(date, "d")}
                  {blocks.some((block) => block.kind === "session") && <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-label="Has lessons" />}
                </span>
                {unavailable && <span className="mt-0.5 block truncate text-[9px] font-medium text-destructive">Unavailable</span>}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-[54px_repeat(7,minmax(128px,1fr))]">
            <div className="relative" style={{ height: totalHeight }}>
              {hours.map((hour) => (
                <span
                  key={hour}
                  className="absolute right-1 -translate-y-1/2 text-[9px] text-muted-foreground"
                  style={{ top: (hour - startHour) * HOUR_HEIGHT }}
                >
                  {formatMinute(hour * 60)}
                </span>
              ))}
            </div>
            {dayData.map(({ key, windows, unavailable, blocks }) => (
              <div
                key={key}
                className={`relative border-l border-border ${unavailable ? "bg-destructive/[0.035]" : ""}`}
                style={{ height: totalHeight }}
                data-testid={`timeline-day-${key}`}
              >
                {hours.map((hour) => (
                  <div
                    key={hour}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 border-t border-border/70"
                    style={{ top: (hour - startHour) * HOUR_HEIGHT }}
                  />
                ))}
                {windows.map((window, index) => {
                  const top = (timeOfDay(window.startTime) - startHour * 60) / 60 * HOUR_HEIGHT;
                  const height = (timeOfDay(window.endTime) - timeOfDay(window.startTime)) / 60 * HOUR_HEIGHT;
                  return (
                    <div
                      key={`${window.dayOfWeek}-${window.startTime}-${index}`}
                      title={`Available ${formatMinute(timeOfDay(window.startTime))} to ${formatMinute(timeOfDay(window.endTime))}`}
                      aria-label={`Available from ${formatMinute(timeOfDay(window.startTime))} to ${formatMinute(timeOfDay(window.endTime))}`}
                      className="absolute inset-x-1 z-0 rounded-md border border-accent/10 bg-accent/[0.07]"
                      style={{ top, height }}
                    />
                  );
                })}
                {blocks.map((block) => {
                  const top = (block.startMinute - startHour * 60) / 60 * HOUR_HEIGHT;
                  const height = block.durationMinutes / 60 * HOUR_HEIGHT;
                  if (block.kind === "travel") {
                    return (
                      <div
                        key={block.id}
                        title={`${block.durationMinutes}-minute protected travel buffer between lessons`}
                        aria-label={`${block.durationMinutes}-minute travel buffer`}
                        className="absolute inset-x-1 z-20 flex items-center overflow-hidden rounded border border-dashed border-amber-600/45 bg-amber-50/95 px-1 text-[9px] font-semibold leading-none text-amber-950"
                        style={{ top, height: Math.max(14, height) }}
                        data-testid={`calendar-week-travel-${block.fromSession.id}-${block.toSession.id}`}
                      >
                        <MapPin size={10} className="mr-1 shrink-0" />
                        <span className="truncate">Travel · {block.durationMinutes}m</span>
                      </div>
                    );
                  }

                  const { session } = block;
                  return (
                    <article
                      key={block.id}
                      title={`${session.subject}: ${formatMinute(block.startMinute)} to ${formatMinute(block.startMinute + block.durationMinutes)} (${block.durationMinutes} minutes)`}
                      aria-label={`${session.subject}, ${formatMinute(block.startMinute)} to ${formatMinute(block.startMinute + block.durationMinutes)}, ${block.durationMinutes} minutes`}
                      className={`absolute inset-x-1 z-30 overflow-hidden rounded-md border px-1.5 py-1 text-[9px] shadow-sm ${statusClasses(session)}`}
                      style={{ top, height: Math.max(24, height) }}
                      data-testid={`calendar-week-session-${session.id}`}
                    >
                      <p className="truncate font-semibold">{session.subject}</p>
                      <p className="truncate leading-tight">
                        {formatMinute(block.startMinute)} · {block.durationMinutes}m
                        {session.lessonMode && (
                          <span className="ml-1 inline-flex items-center align-middle">
                            {session.lessonMode === "online" ? <Video size={9} /> : <MapPin size={9} />}
                          </span>
                        )}
                      </p>
                    </article>
                  );
                })}
              </div>
            ))}
          </div>
          </div>
        </div>
      </div>
      <div className="mt-3 hidden flex-wrap gap-x-4 gap-y-2 border-t border-border px-1 pt-3 text-[11px] text-muted-foreground md:flex">
        <span className="inline-flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-sm bg-primary" /> Booked lesson</span>
        <span className="inline-flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-sm bg-amber-300" /> Pending request</span>
        <span className="inline-flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-sm border border-accent/30 bg-accent/15" /> Available hours</span>
        <span className="inline-flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-sm border border-dashed border-amber-600/60 bg-amber-50" /> Travel buffer</span>
        <span className="inline-flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-sm bg-destructive/20" /> Unavailable day</span>
      </div>
    </div>
  );
}
