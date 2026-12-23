/**
 * Run: node --test tests/revenueSummary.test.js
 *
 * Access rules run without infrastructure. The totals tests need a disposable
 * Postgres with this service's schema and are skipped unless
 * REVENUE_TEST_DATABASE_URL points at one. They delete every transaction,
 * refund and dispute in it.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const DB_URL = process.env.REVENUE_TEST_DATABASE_URL;
process.env.DATABASE_URL = DB_URL || 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.STRIPE_SECRET_KEY = 'sk_test_unused';

const express = require('express');
const prisma = require('../src/config/prismaClient');
const { getRevenueSummary, getRevenueMovements, getRevenueTrends, periodStarts } = require('../src/services/revenueSummary.service');
const routes = require('../src/routes/stripe.routes');

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
  });
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

test('periods start at Dubai midnight', () => {
  const starts = (now) => Object.values(periodStarts(new Date(now))).map((d) => d.toISOString());

  assert.deepEqual(starts('2026-12-22T19:59:59Z'), ['2026-12-21T20:00:00.000Z', '2026-11-30T20:00:00.000Z']);
  assert.deepEqual(starts('2026-12-22T20:00:00Z'), ['2026-12-22T20:00:00.000Z', '2026-11-30T20:00:00.000Z']);
  assert.deepEqual(starts('2026-12-31T20:00:00Z'), ['2026-12-31T20:00:00.000Z', '2026-12-31T20:00:00.000Z']);
});

test('access to the revenue summary', async (t) => {
  let profile;
  const profileService = await listen((req, res) => {
    res.statusCode = profile.status || 200;
    res.end(JSON.stringify({ success: true, data: profile.data }));
  });
  process.env.PROFILE_SERVICE_URL = urlOf(profileService);

  const app = express();
  app.use('/api/payments/stripe', routes);
  const server = await listen(app);
  t.after(() => {
    server.close();
    profileService.close();
  });

  // Allowed callers reach the database, which is stubbed here.
  const realQuery = prisma.$queryRaw;
  let queried;
  prisma.$queryRaw = async (strings, ...values) => {
    // Interpolated SQL fragments carry their own parameters.
    queried = values.flatMap((v) => v?.values ?? [v]);
    return [{ today: '1.00', currentMonth: '2.00' }];
  };
  t.after(() => {
    prisma.$queryRaw = realQuery;
  });

  const admin = (extra) => ({ data: { userId: 'u1', hospitalId: 'H1', subRole: 'MASTER_ADMIN', permissions: [], ...extra } });
  const own = { 'x-user-id': 'u1', 'x-user-role': 'HOSPITAL_ADMIN', 'x-tenant-id': 'H1' };
  const call = async (headers, answer = admin()) => {
    profile = answer;
    queried = undefined;
    const res = await fetch(`${urlOf(server)}/api/payments/stripe/hospital/revenue-summary`, { headers });
    return { status: res.status, body: await res.json(), queried };
  };

  await t.test('a master admin and a permitted sub-admin get the figures for their hospital', async () => {
    for (const answer of [admin(), admin({ subRole: 'ADMIN', permissions: ['revenue'] })]) {
      const res = await call(own, answer);

      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data, { currency: 'AED', today: '1.00', currentMonth: '2.00' });
      assert.ok(res.queried.includes('H1'));
    }
  });

  await t.test('everyone else is refused without touching the data', async () => {
    const refused = [
      [{ ...own, 'x-user-role': 'DOCTOR' }],
      [{ ...own, 'x-user-id': '' }],
      [{ 'x-user-id': 'u1', 'x-user-role': 'HOSPITAL_ADMIN' }],
      [own, admin({ subRole: 'ADMIN', permissions: ['doctors'] })],
      [own, admin({ hospitalId: 'H2' })],
      [own, admin({ userId: 'someone-else' })],
      [own, { status: 404 }],
    ];

    for (const [headers, answer] of refused) {
      const res = await call(headers, answer);
      assert.equal(res.status, 403, JSON.stringify([headers, answer]));
      assert.equal(res.queried, undefined);
    }
  });

  const list = async (query, answer = admin()) => {
    profile = answer;
    queried = undefined;
    const res = await fetch(`${urlOf(server)}/api/payments/stripe/hospital/revenue-summary/movements${query}`, { headers: own });
    return { status: res.status, queried };
  };

  await t.test('the list follows the same access rules and needs a known period', async () => {
    assert.equal((await list('?period=today')).status, 200);
    assert.deepEqual(await list('?period=today', admin({ subRole: 'ADMIN', permissions: [] })), { status: 403, queried: undefined });
    for (const query of ['', '?period=year', '?period=toString', '?period=today&period=month']) {
      assert.deepEqual(await list(query), { status: 400, queried: undefined }, query);
    }
  });

  const trends = async (query, headers = own, answer = admin()) => {
    profile = answer;
    queried = undefined;
    const res = await fetch(`${urlOf(server)}/api/payments/stripe/hospital/revenue-trends${query}`, { headers });
    return { status: res.status, queried };
  };

  await t.test('trends follow the same access rules and need a known period', async () => {
    for (const period of ['1m', '6m', '12m']) {
      const res = await trends(`?period=${period}&hospitalId=H2`);
      assert.equal(res.status, 200, period);
      assert.ok(res.queried.includes('H1') && !res.queried.includes('H2'));
    }
    assert.deepEqual(await trends('?period=1m', own, admin({ subRole: 'ADMIN', permissions: ['doctors'] })), { status: 403, queried: undefined });
    assert.deepEqual(await trends('?period=1m', { ...own, 'x-tenant-id': 'H2' }), { status: 403, queried: undefined });
    for (const query of ['', '?period=1y', '?period=toString', '?period=1m&period=6m']) {
      assert.deepEqual(await trends(query), { status: 400, queried: undefined }, query);
    }
  });

  await t.test('a failed permission lookup is an error, not zero revenue', async () => {
    const res = await call(own, { status: 500 });

    assert.equal(res.status, 502);
    assert.equal(res.body.data, undefined);
    assert.equal(res.queried, undefined);
  });
});

test('totals from the database', { skip: !DB_URL && 'REVENUE_TEST_DATABASE_URL not set' }, async (t) => {
  t.after(() => prisma.$disconnect());
  await prisma.refund.deleteMany();
  await prisma.dispute.deleteMany();
  await prisma.transaction.deleteMany();

  const now = new Date('2026-12-22T10:00:00Z');
  const todayStart = '2026-12-21T20:00:00.000Z';
  const monthStart = '2026-11-30T20:00:00.000Z';
  const justBefore = (iso) => new Date(Date.parse(iso) - 1);

  let n = 0;
  const pay = (hospitalId, grossAmount, paidAt, status = 'SUCCESS') =>
    prisma.transaction.create({
      data: {
        appointmentId: `a${(n += 1)}`, patientId: 'p', hospitalId, grossAmount, commissionAmount: '0',
        // Created long before, so only the payment time can place it in a period.
        createdAt: new Date('2026-01-01'), paidAt: paidAt && new Date(paidAt), status,
      },
    });
  const refund = (tx, amount, processedAt, status = 'PROCESSED') =>
    prisma.refund.create({
      data: { transactionId: tx.id, amount, reason: 'r', reasonCategory: 'ADMIN_MANUAL', status, processedAt: processedAt && new Date(processedAt) },
    });
  const dispute = (tx, amount, updatedAt, status) =>
    prisma.dispute.create({ data: { transactionId: tx.id, stripeDisputeId: `d${(n += 1)}`, amount, status, updatedAt: new Date(updatedAt) } });
  const summary = (hospitalId) => getRevenueSummary(hospitalId, now);
  const figures = (today, currentMonth) => ({ currency: 'AED', today, currentMonth });

  await t.test('no transactions', async () => {
    assert.deepEqual(await summary('H1'), figures('0.00', '0.00'));
  });

  await t.test('counts by payment time on the Dubai boundaries, exactly', async () => {
    await pay('H1', '0.10', todayStart);
    await pay('H1', '0.20', now);
    await pay('H1', '100.00', justBefore(todayStart));
    await pay('H1', '50.00', monthStart, 'PARTIALLY_REFUNDED');
    await pay('H1', '999.00', justBefore(monthStart));
    await pay('H1', '999.00', null, 'PENDING');
    await pay('H1', '999.00', null, 'FAILED');
    await pay('H2', '7.00', now);

    assert.deepEqual(await summary('H1'), figures('0.30', '150.30'));
    assert.deepEqual(await summary('H2'), figures('7.00', '7.00'));
  });

  await t.test('completed refunds and lost disputes come off when they happen', async () => {
    const old = await pay('H3', '500.00', '2026-10-05T10:00:00Z', 'PARTIALLY_REFUNDED');
    const fresh = await pay('H3', '200.00', now);
    await refund(old, '30.00', now);
    await refund(fresh, '20.00', justBefore(todayStart), 'COMPLETED');
    await refund(fresh, '99.00', null, 'PENDING');
    await refund(fresh, '99.00', null, 'PROCESSING');
    await refund(fresh, '99.00', now, 'FAILED');
    await dispute(old, '40.00', now, 'LOST');
    await dispute(fresh, '99.00', now, 'NEEDS_RESPONSE');
    await dispute(fresh, '99.00', now, 'WON');

    // today: 200 - 30 - 40; month: also - 20
    assert.deepEqual(await summary('H3'), figures('130.00', '110.00'));
  });

  await t.test('refunds can exceed collections', async () => {
    const old = await pay('H4', '80.00', '2026-10-05T10:00:00Z', 'REFUNDED');
    await refund(old, '80.00', now);

    assert.deepEqual(await summary('H4'), figures('-80.00', '-80.00'));
  });
});

test('the list behind each figure', { skip: !DB_URL && 'REVENUE_TEST_DATABASE_URL not set' }, async (t) => {
  t.after(() => prisma.$disconnect());
  const now = new Date('2026-12-22T10:00:00Z');
  const page = (hospitalId, period, skip = 0, take = 50) => getRevenueMovements(hospitalId, period, { skip, take }, now);

  // Uses the rows the totals test left behind.
  await t.test('adds up to the card for every hospital and period', async () => {
    for (const hospitalId of ['H1', 'H2', 'H3', 'H4', 'H9']) {
      const summary = await getRevenueSummary(hospitalId, now);
      for (const [period, figure] of [['today', summary.today], ['month', summary.currentMonth]]) {
        const { rows, count, total } = await page(hospitalId, period);
        const cents = rows.reduce((sum, r) => sum + Math.round(Number(r.amount) * 100), 0);

        assert.equal(total, figure, `${hospitalId} ${period}`);
        assert.equal(cents, Math.round(Number(figure) * 100));
        assert.equal(rows.length, count);
      }
    }
  });

  await t.test('pages newest first without losing the total', async () => {
    const all = await page('H3', 'month');
    const first = await page('H3', 'month', 0, 3);
    const second = await page('H3', 'month', 3, 3);
    const beyond = await page('H3', 'month', 300, 3);

    assert.deepEqual([...first.rows, ...second.rows], all.rows);
    assert.deepEqual(all.rows.map((r) => r.at.getTime()), all.rows.map((r) => r.at.getTime()).sort((a, b) => b - a));
    assert.deepEqual(all.rows.map((r) => r.type).sort(), ['DISPUTE', 'PAYMENT', 'REFUND', 'REFUND']);
    assert.deepEqual([beyond.rows, beyond.count, beyond.total], [[], all.count, all.total]);
  });
});

test('trends for the chart', { skip: !DB_URL && 'REVENUE_TEST_DATABASE_URL not set' }, async (t) => {
  t.after(() => prisma.$disconnect());
  const now = new Date('2026-12-22T10:00:00Z');
  const trends = (hospitalId, period, at = now) => getRevenueTrends(hospitalId, period, at);
  const cents = (value) => Math.round(Number(value) * 100);
  const nonZero = ({ series }) => series.filter((b) => b.collections !== '0.00').map((b) => [b.date, b.collections]);

  // Uses the rows the totals test left behind.
  await t.test('agrees with the summary card for every hospital', async () => {
    for (const hospitalId of ['H1', 'H2', 'H3', 'H4', 'H9']) {
      const summary = await getRevenueSummary(hospitalId, now);
      const month = await trends(hospitalId, '1m');

      assert.equal(month.total, summary.currentMonth, hospitalId);
      assert.equal(month.series.at(-1).collections, summary.today);
      assert.equal(month.series.reduce((sum, b) => sum + cents(b.collections), 0), cents(month.total));
      for (const period of ['6m', '12m']) {
        assert.equal((await trends(hospitalId, period)).series.at(-1).collections, summary.currentMonth);
      }
    }
  });

  await t.test('buckets are complete, in order and in Dubai time', async () => {
    const [month, half, year] = await Promise.all(['1m', '6m', '12m'].map((p) => trends('H1', p)));

    assert.equal(month.granularity, 'day');
    assert.deepEqual([month.series.length, month.series[0].date, month.series.at(-1).date], [22, '2026-12-01', '2026-12-22']);
    assert.deepEqual(half.series.map((b) => b.date), ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01']);
    assert.deepEqual([year.series.length, year.series[0].date], [12, '2026-01-01']);
    // 999.00 was paid one second before December began in Dubai.
    assert.deepEqual(nonZero(half), [['2026-11-01', '999.00'], ['2026-12-01', '150.30']]);
    assert.deepEqual(nonZero(month), [['2026-12-01', '50.00'], ['2026-12-21', '100.00'], ['2026-12-22', '0.30']]);
  });

  await t.test('adjustments can make a bucket negative', async () => {
    assert.deepEqual(nonZero(await trends('H4', '6m')), [['2026-10-01', '80.00'], ['2026-12-01', '-80.00']]);
  });

  await t.test('the window rolls over a year end', async () => {
    // 00:30 on 1 Jan 2027 in Dubai.
    const later = new Date('2026-12-31T20:30:00Z');
    const year = await trends('H9', '12m', later);
    const month = await trends('H9', '1m', later);

    assert.deepEqual([year.series[0].date, year.series.at(-1).date], ['2026-02-01', '2027-01-01']);
    assert.deepEqual(month.series, [{ date: '2027-01-01', collections: '0.00' }]);
    assert.equal(month.total, '0.00');
  });
});
