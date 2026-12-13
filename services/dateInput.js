// Pure DD/MM/YYYY <-> YYYY-MM-DD conversion helpers for the custom DatePicker.
//
// The controlled value exchanged with the rest of the app is always the
// existing YYYY-MM-DD string (or "" for an empty optional field). These helpers
// never construct a Date from a date-only string, so there is no UTC shift.

import { formatDisplayDate } from "./dateFormat.js";

const DDMMYYYY_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

const pad = (n) => String(n).padStart(2, "0");

const daysInMonth = (year, month) => new Date(year, month, 0).getDate();

/**
 * Strictly parse a DD/MM/YYYY string.
 * Rejects impossible dates (e.g. 31/02/2026) and non-leap 29/02.
 * @returns {{year:number, month:number, day:number} | null}
 */
export function parseDDMMYYYY(input) {
  if (typeof input !== "string") return null;
  const match = input.trim().match(DDMMYYYY_RE);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

/**
 * Convert a DD/MM/YYYY string to the canonical YYYY-MM-DD value.
 * Returns null when the input is empty or invalid.
 * @returns {string | null}
 */
export function toISODate(input) {
  const parsed = parseDDMMYYYY(input);
  if (!parsed) return null;
  return `${parsed.year}-${pad(parsed.month)}-${pad(parsed.day)}`;
}

/**
 * Convert a stored YYYY-MM-DD value to DD/MM/YYYY for display.
 * Returns "" for missing/invalid values. Timezone-safe for date-only strings.
 * @returns {string}
 */
export function fromISODate(value) {
  if (!value) return "";
  return formatDisplayDate(value) ?? "";
}

/**
 * Whether an ISO (YYYY-MM-DD) date is within the optional min/max range.
 * Missing bounds are open-ended. Invalid iso returns false.
 * @returns {boolean}
 */
export function isWithinRange(iso, min, max) {
  if (!iso) return false;
  if (min && iso < min) return false;
  if (max && iso > max) return false;
  return true;
}