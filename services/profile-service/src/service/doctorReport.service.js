const { Prisma } = require('@prisma/client');
const prisma = require('../prisma/prisma');

const statuses = {
  ACTIVE: 'active',
  INACTIVE: 'inactive',
  ON_LEAVE: 'onLeave',
  PENDING: 'pending',
};

function rosterScope(hospitalId) {
  if (typeof hospitalId !== 'string' || !hospitalId.trim()) {
    throw new Error('hospitalId is required');
  }

  return Prisma.sql`(d."hospitalId" = ${hospitalId} OR ${hospitalId} = ANY(d."assignedHospitalIds"))`;
}

const specialtyLabel = Prisma.sql`
  NULLIF(regexp_replace(d."primarySpecialization", '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')
`;
const specialtyKey = Prisma.sql`LOWER(${specialtyLabel})`;

async function getDoctorReportRoster(hospitalId, now = new Date()) {
  const scope = rosterScope(hospitalId);
  const groups = await prisma.$queryRaw`
    SELECT d."status"::text AS "status", ${specialtyKey} AS "key",
      MIN(${specialtyLabel}) AS "label", COUNT(*)::int AS "doctorCount"
    FROM "doctor" d
    WHERE ${scope}
    GROUP BY d."status", ${specialtyKey}
    ORDER BY "key" NULLS LAST, "label"
  `;

  const summary = { asOf: now.toISOString(), total: 0, active: 0, inactive: 0, onLeave: 0, pending: 0 };
  const specialties = new Map();
  for (const { status, key, label, doctorCount } of groups) {
    summary[statuses[status]] += doctorCount;
    summary.total += doctorCount;

    const specialty = specialties.get(key);
    if (specialty) {
      specialty.doctorCount += doctorCount;
    } else {
      specialties.set(key, { key, label, doctorCount });
    }
  }

  return {
    ...summary,
    specializationCount: specialties.size - Number(specialties.has(null)),
    specializations: [...specialties.values()],
  };
}

function profileConditions(hospitalId, { doctorId, specialization, status, search }) {
  const scope = rosterScope(hospitalId);
  const conditions = [scope];
  if (doctorId !== undefined) conditions.push(Prisma.sql`d."id" = ${doctorId}`);
  if (specialization !== undefined) {
    conditions.push(Prisma.sql`${specialtyKey} IS NOT DISTINCT FROM LOWER(${specialization}::text)`);
  }
  if (status !== undefined) {
    if (!Object.hasOwn(statuses, status)) throw new Error('Invalid doctor status');
    conditions.push(Prisma.sql`d."status"::text = ${status}`);
  }
  const name = search?.trim();
  if (name) conditions.push(Prisma.sql`strpos(LOWER(d."fullName"), LOWER(${name}::text)) > 0`);

  return Prisma.join(conditions, ' AND ');
}

async function getDoctorReportProfiles(hospitalId, filters = {}) {
  return prisma.$queryRaw`
    SELECT d."id" AS "doctorId", d."fullName" AS "name", d."status"::text AS "status",
      ${specialtyKey} AS "specializationKey", ${specialtyLabel} AS "specialization"
    FROM "doctor" d
    WHERE ${profileConditions(hospitalId, filters)}
    ORDER BY LOWER(d."fullName"), d."id"
  `;
}

async function getDoctorReportOptions(hospitalId, { page, ...filters }) {
  const pageSize = 20;
  const offset = (page - 1) * pageSize;
  const [result] = await prisma.$queryRaw`
    WITH matching AS (
      SELECT d."id", d."fullName" AS "label"
      FROM "doctor" d
      WHERE ${profileConditions(hospitalId, filters)}
    ),
    page AS (
      SELECT "id", "label" FROM matching
      ORDER BY LOWER("label"), "id"
      LIMIT ${pageSize} OFFSET ${offset}
    )
    SELECT
      (SELECT COUNT(*)::int FROM matching) AS "total",
      COALESCE(jsonb_agg(page ORDER BY LOWER(page."label"), page."id"), '[]'::jsonb) AS "doctors"
    FROM page
  `;

  return { doctors: result.doctors, pagination: { page, totalPages: Math.ceil(result.total / pageSize) } };
}

module.exports = { getDoctorReportRoster, getDoctorReportProfiles, getDoctorReportOptions };