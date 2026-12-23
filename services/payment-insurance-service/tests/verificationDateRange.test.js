'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeVerificationDateRange,
  VerificationDateRangeError,
} = require('../src/utils/verificationDateRange');

test('omitted dates produce no bounds', () => {
  assert.deepEqual(normalizeVerificationDateRange(), {});
});

test('normalizes a date range in Dubai using an exclusive upper bound', () => {
  assert.deepEqual(normalizeVerificationDateRange('2026-12-21', '2026-12-23'), {
    createdAtFrom: new Date('2026-12-20T20:00:00.000Z'),
    createdAtBefore: new Date('2026-12-23T20:00:00.000Z'),
  });
});

test('same-day leap-year range ends at the start of the next month', () => {
  assert.deepEqual(normalizeVerificationDateRange('2024-02-29', '2024-02-29'), {
    createdAtFrom: new Date('2024-02-28T20:00:00.000Z'),
    createdAtBefore: new Date('2024-02-29T20:00:00.000Z'),
  });
});

test('supports each boundary independently and advances the end across years', () => {
  assert.deepEqual(normalizeVerificationDateRange('2026-12-21'), {
    createdAtFrom: new Date('2026-12-20T20:00:00.000Z'),
  });
  assert.deepEqual(normalizeVerificationDateRange(undefined, '2026-12-31'), {
    createdAtBefore: new Date('2026-12-31T20:00:00.000Z'),
  });
});

test('rejects non-string, empty, malformed and impossible dates for either field', () => {
  const invalidDates = [
    null, 20261221, [], {},
    '', ' 2026-12-21', '2026-12-21\n', '2026-2-01', '2026-12-21T00:00:00Z',
    '0000-01-01', '2026-00-21', '2026-12-00', '2026-13-01', '2026-04-31',
    '1900-02-29', '2026-02-29',
  ];
  for (const invalid of invalidDates) {
    assert.throws(() => normalizeVerificationDateRange(invalid), {
      name: 'Error',
      message: /^startDate must/,
    });
    assert.throws(() => normalizeVerificationDateRange(undefined, invalid), {
      name: 'Error',
      message: /^endDate must/,
    });
  }
});

test('rejects a reversed range', () => {
  assert.throws(() => normalizeVerificationDateRange('2026-12-22', '2026-12-21'), VerificationDateRangeError);
});
