/**
 * The month-end report's months and clock. No imports, so the Month-end page
 * runs exactly the rules the server and the tests do (lib/month-end-report.ts
 * re-exports them; the page cannot import that module, which reads the
 * database).
 */

/** `YYYY-MM`, 2000–2099, else null. */
export function parseReportMonth(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /^(20\d\d)-(0[1-9]|1[0-2])$/.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}` : null;
}

/** Minutes behind UTC at an instant, as `Date.prototype.getTimezoneOffset()` (UTC+2 is -120). */
export type OffsetAt = (at: Date) => number;

/**
 * A named time zone's offset at any instant — summer time included, which one
 * fixed offset cannot give for a month read in another season. Null when the
 * name is not a zone this runtime knows.
 */
export function zoneOffset(timeZone: string | null | undefined): OffsetAt | null {
  if (!timeZone) return null;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    return null;
  }
  return (at) => {
    const part: Record<string, number> = {};
    for (const p of format.formatToParts(at)) part[p.type] = Number(p.value);
    const local = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute);
    return Math.floor(at.getTime() / 60_000) - local / 60_000;
  };
}

/**
 * The month `now` falls in, in the viewer's time zone, as `YYYY-MM`.
 * @param offsetMinutes As `Date.prototype.getTimezoneOffset()` (UTC+2 is -120).
 */
export function currentMonth(now: Date, offsetMinutes = 0): string {
  const local = new Date(now.getTime() - offsetMinutes * 60_000);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The month before the one `now` falls in, in the viewer's time zone: month-end reports the month just closed. */
export function previousMonth(now: Date, offsetMinutes = 0): string {
  const local = new Date(now.getTime() - offsetMinutes * 60_000);
  const d = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
