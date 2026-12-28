/**
 * Calendar ranges for the hospital consultation summary, in Asia/Dubai days.
 * Dubai is a fixed UTC+4 with no daylight saving.
 *
 * Every range is { from, before }: `from` inclusive, `before` exclusive.
 */
const DUBAI_OFFSET_MS = 4 * 60 * 60 * 1000;

function getSummaryDateRanges(now = new Date()) {
  // Shifted so that the getUTC* accessors read the Dubai calendar date.
  const local = new Date(now.getTime() + DUBAI_OFFSET_MS);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const day = local.getUTCDate();
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;

  // Date.UTC normalises day and month overflow across month and year ends.
  const dubaiMidnight = (y, m, d) => new Date(Date.UTC(y, m, d) - DUBAI_OFFSET_MS);
  const fromToday = (offset) => dubaiMidnight(year, month, day + offset);
  const range = (from, before) => ({ from, before });

  return {
    today: range(fromToday(0), fromToday(1)),
    yesterday: range(fromToday(-1), fromToday(0)),
    next7Days: range(fromToday(0), fromToday(7)),
    next30Days: range(fromToday(0), fromToday(30)),
    currentWeek: range(fromToday(-daysSinceMonday), fromToday(7 - daysSinceMonday)),
    currentMonth: range(dubaiMidnight(year, month, 1), dubaiMidnight(year, month + 1, 1)),
  };
}

/** The last `count` Dubai calendar months, oldest first, ending with the current one. */
function getRecentMonthRanges(now = new Date(), count = 6) {
  const local = new Date(now.getTime() + DUBAI_OFFSET_MS);
  const start = (offset) =>
    new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + offset, 1));

  return Array.from({ length: count }, (_, i) => {
    const offset = i - count + 1;
    return {
      month: start(offset).toISOString().slice(0, 7),
      from: new Date(start(offset).getTime() - DUBAI_OFFSET_MS),
      before: new Date(start(offset + 1).getTime() - DUBAI_OFFSET_MS),
    };
  });
}

module.exports = { getSummaryDateRanges, getRecentMonthRanges, DUBAI_OFFSET_MS };
