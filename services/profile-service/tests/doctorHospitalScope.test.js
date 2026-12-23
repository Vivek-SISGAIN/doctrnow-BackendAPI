/**
 * Run: node --test tests/*.test.js
 *
 * No database: the Prisma client is replaced by a stub that records each `where`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

let findManyWhere;
let countWhere;

const prismaPath = require.resolve('../src/prisma/prisma');
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: {
    doctor: {
      findMany: async ({ where }) => {
        findManyWhere = where;
        return [];
      },
      count: async ({ where }) => {
        countWhere = where;
        return 0;
      }
    }
  }
};

const service = require('../src/service/doctor.service');

service._enrichDoctorProfiles = async (doctors) => doctors;

const scope = { OR: [{ hospitalId: 'H1' }, { assignedHospitalIds: { has: 'H1' } }] };

const cases = [
  {},
  { search: 'ahmed' },
  { search: 'ahmed', status: 'ACTIVE' },
  { OR: [{ fullName: 'x' }] },
  { AND: [] },
  { hospitalId: 'H2' }
];

for (const filters of cases) {
  test(`stays in the hospital with ${JSON.stringify(filters)}`, async () => {
    await service.findDocByHospital({ hospitalId: 'H1' }, filters);

    assert.deepEqual(findManyWhere.AND[0], scope);
    assert.deepEqual(countWhere, findManyWhere);
  });
}

test('search is still applied', async () => {
  await service.findDocByHospital({ hospitalId: 'H1' }, { search: 'ahmed' });

  assert.deepEqual(findManyWhere.AND[1].OR[0], {
    fullName: { contains: 'ahmed', mode: 'insensitive' }
  });
});

test('refuses to list without a hospital', async () => {
  await assert.rejects(() => service.findDocByHospital({ hospitalId: '' }), /Hospital ID is required/);
});
