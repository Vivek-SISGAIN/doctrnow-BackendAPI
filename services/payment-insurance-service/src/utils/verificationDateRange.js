'use strict';

const dubaiCalendar = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Dubai',
  calendar: 'gregory',
  numberingSystem: 'latn',
  era: 'short',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});
const millisecondsPerDay = 24 * 60 * 60 * 1000;

class VerificationDateRangeError extends Error {}

function parseCalendarDate(value, name) {
  if (value === undefined) return undefined;

  if (typeof value !== 'string' || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new VerificationDateRangeError(name + ' must use YYYY-MM-DD format');
  }

  const [year, month, day] = value.split('-').map(Number);
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year, month - 1, day);

  if (
    year === 0 ||
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    throw new VerificationDateRangeError(name + ' must be a valid calendar date');
  }

  return calendarDate;
}

function dubaiDateKey(timestamp) {
  const parts = Object.fromEntries(dubaiCalendar.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  const year = parts.era === 'BC' ? 1 - Number(parts.year) : Number(parts.year);
  return year * 10000 + Number(parts.month) * 100 + Number(parts.day);
}

function startOfDubaiDay(calendarDate) {
  const dateKey = calendarDate.getUTCFullYear() * 10000 +
    (calendarDate.getUTCMonth() + 1) * 100 +
    calendarDate.getUTCDate();

  // Find the first instant of the Dubai calendar day using IANA timezone data.
  // Bracketing UTC midnight also covers historical changes to the local offset.
  let lower = calendarDate.getTime() - millisecondsPerDay;
  let upper = calendarDate.getTime() + millisecondsPerDay;
  while (lower < upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    if (dubaiDateKey(middle) < dateKey) lower = middle + 1;
    else upper = middle;
  }

  return new Date(lower);
}

function normalizeVerificationDateRange(startDate, endDate) {
  const start = parseCalendarDate(startDate, 'startDate');
  const end = parseCalendarDate(endDate, 'endDate');

  if (start && end && start > end) {
    throw new VerificationDateRangeError('startDate must be on or before endDate');
  }

  const bounds = {};
  if (start) bounds.createdAtFrom = startOfDubaiDay(start);
  if (end) {
    end.setUTCDate(end.getUTCDate() + 1);
    bounds.createdAtBefore = startOfDubaiDay(end);
  }
  return bounds;
}

module.exports = { normalizeVerificationDateRange, VerificationDateRangeError };
