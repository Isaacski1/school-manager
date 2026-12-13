// Shared user-facing date display formatter.
//
// Standardizes display to DD/MM/YYYY while leaving storage, API contracts,
// parsing, and calculations untouched. Date-only strings (YYYY-MM-DD) are
// formatted component-by-component so no timezone shift can move the day.
// Missing or invalid inputs return null so each call site can apply its own
// existing empty/invalid fallback.

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad = (n) => String(n).padStart(2, "0");

const fromDate = (date) => {
  if (Number.isNaN(date.getTime())) return null;
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
};

/**
 * Format a date value as DD/MM/YYYY for display.
 *
 * Accepts Date, epoch milliseconds, ISO/date strings, and Firestore
 * Timestamp-like objects (anything exposing toDate()). Returns null for
 * missing or invalid values.
 *
 * @param {Date | number | string | { toDate?: () => Date } | null | undefined} value
 * @returns {string | null}
 */
export function formatDisplayDate(value) {
  if (value === null || value === undefined || value === "") return null;

  if (typeof value === "object" && !(value instanceof Date) && typeof value.toDate === "function") {
    let converted;
    try {
      converted = value.toDate();
    } catch {
      return null;
    }
    return formatDisplayDate(converted);
  }

  if (value instanceof Date) return fromDate(value);

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return fromDate(new Date(value));
  }

  const str = String(value).trim();
  if (!str) return null;

  const match = str.match(DATE_ONLY_RE);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const check = new Date(year, month - 1, day);
    if (
      check.getFullYear() !== year ||
      check.getMonth() !== month - 1 ||
      check.getDate() !== day
    ) {
      return null;
    }
    return `${pad(day)}/${pad(month)}/${year}`;
  }

  return fromDate(new Date(str));
}