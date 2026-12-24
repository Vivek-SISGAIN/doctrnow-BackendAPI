const prisma = require('../prisma/prisma');

// Common drug-class interaction pairs for deterministic local safety checks (FSD 5.4)
const CRITICAL_INTERACTING_CLASSES = [
  ['ACE Inhibitor', 'Potassium-Sparing Diuretic'],
  ['Anticoagulant', 'NSAID'],
  ['Nitrate', 'PDE5 Inhibitor'],
];

const MAJOR_INTERACTING_CLASSES = [
  ['Statin', 'Macrolide Antibiotic'],
  ['ACE Inhibitor', 'NSAID'],
  ['Beta Blocker', 'Calcium Channel Blocker'],
  ['Benzodiazepine', 'Opioid Analgesic'],
];

class MedicationService {
  /**
   * Search medications in local UAE Medication Master DB.
   * Supports query (min 3 chars unless filter provided), drugClass, indication, form, brandOrGeneric.
   */
  async search({ q, drugClass, indication, form, brandOrGeneric, doctorId, includeDiscontinued = false, limit = 25 }) {
    const trimmedQ = (q || '').trim();
    const where = includeDiscontinued ? {} : { isDiscontinued: false };

    if (drugClass) {
      where.drugClass = { contains: drugClass, mode: 'insensitive' };
    }
    if (indication) {
      where.indications = { has: indication };
    }

    const candidates = await prisma.medication.findMany({
      where,
      take: 200,
      orderBy: { genericName: 'asc' },
    });

    let filtered = candidates;

    if (trimmedQ.length >= 1) {
      const needle = trimmedQ.toLowerCase();
      filtered = filtered.filter((med) => {
        const genericMatch = med.genericName.toLowerCase().includes(needle);
        const brandMatch = (med.brandNames || []).some((b) => b.toLowerCase().includes(needle));
        const classMatch = med.drugClass.toLowerCase().includes(needle);
        const indicationMatch = (med.indications || []).some((i) => i.toLowerCase().includes(needle));
        if (brandOrGeneric === 'GENERIC') return genericMatch;
        if (brandOrGeneric === 'BRAND') return brandMatch;
        return genericMatch || brandMatch || classMatch || indicationMatch;
      });
    }

    if (form) {
      const formNeedle = form.toLowerCase();
      filtered = filtered.filter((med) => {
        const fas = Array.isArray(med.formsAndStrengths) ? med.formsAndStrengths : [];
        return fas.some((item) => String(item?.form || '').toLowerCase() === formNeedle);
      });
    }

    // Prioritize doctor's favorites and recently prescribed medications
    let favoriteIds = new Set();
    let recentNames = new Set();
    if (doctorId) {
      const [favs, recents] = await Promise.all([
        prisma.doctorFavoriteMedication.findMany({ where: { doctorId }, select: { medicationId: true } }),
        prisma.prescriptionMedication.findMany({
          where: { prescription: { doctorId } },
          select: { name: true },
          orderBy: { createdAt: 'desc' },
          take: 30,
        }),
      ]);
      favoriteIds = new Set(favs.map((f) => f.medicationId));
      recentNames = new Set(recents.map((r) => r.name.toLowerCase()));
    }

    const enriched = filtered.map((med) => ({
      ...med,
      isFavorite: favoriteIds.has(med.id),
      isRecentlyUsed: recentNames.has(med.genericName.toLowerCase()),
    }));

    enriched.sort((a, b) => {
      if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1;
      if (a.isRecentlyUsed !== b.isRecentlyUsed) return a.isRecentlyUsed ? -1 : 1;
      return a.genericName.localeCompare(b.genericName);
    });

    return enriched.slice(0, parseInt(limit, 10) || 25);
  }

  /**
   * Server-side paginated & filtered Medication Master query for Admin Portal.
   */
  async searchPaginated({
    q,
    drugClass,
    form,
    status = 'ALL',
    controlled = 'ALL',
    sourceVersion,
    page = 1,
    limit = 10,
  } = {}) {
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const trimmedQ = (q || '').trim();

    const where = {};
    if (status === 'ACTIVE') where.isDiscontinued = false;
    else if (status === 'DISCONTINUED') where.isDiscontinued = true;

    if (controlled === 'CONTROLLED') where.isControlled = true;
    else if (controlled === 'STANDARD') where.isControlled = false;

    if (drugClass && drugClass !== 'ALL') {
      where.drugClass = { equals: drugClass, mode: 'insensitive' };
    }
    if (sourceVersion && sourceVersion !== 'ALL') {
      where.sourceVersion = sourceVersion;
    }
    if (trimmedQ) {
      where.OR = [
        { genericName: { contains: trimmedQ, mode: 'insensitive' } },
        { drugClass: { contains: trimmedQ, mode: 'insensitive' } },
        { manufacturer: { contains: trimmedQ, mode: 'insensitive' } },
        { ddcCode: { contains: trimmedQ, mode: 'insensitive' } },
        { ddscCode: { contains: trimmedQ, mode: 'insensitive' } },
        { edeReference: { contains: trimmedQ, mode: 'insensitive' } },
        { routeOfAdministration: { contains: trimmedQ, mode: 'insensitive' } },
        { brandNames: { has: trimmedQ } },
        { indications: { has: trimmedQ } },
      ];
    }

    const [totalAll, totalDiscontinued, totalControlled] = await Promise.all([
      prisma.medication.count(),
      prisma.medication.count({ where: { isDiscontinued: true } }),
      prisma.medication.count({ where: { isControlled: true } }),
    ]);

    const stats = {
      total: totalAll,
      active: totalAll - totalDiscontinued,
      controlled: totalControlled,
      discontinued: totalDiscontinued,
    };

    const formFilter = form && form !== 'ALL' ? form.toLowerCase() : null;

    if (!formFilter) {
      const [total, items] = await Promise.all([
        prisma.medication.count({ where }),
        prisma.medication.findMany({
          where,
          orderBy: { genericName: 'asc' },
          skip: (safePage - 1) * safeLimit,
          take: safeLimit,
        }),
      ]);
      return {
        items,
        pagination: {
          page: safePage,
          limit: safeLimit,
          total,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
        stats,
      };
    }

    const candidates = await prisma.medication.findMany({
      where,
      orderBy: { genericName: 'asc' },
    });
    const matched = candidates.filter((med) => {
      const fas = Array.isArray(med.formsAndStrengths) ? med.formsAndStrengths : [];
      return fas.some((f) => String(f?.form || '').toLowerCase() === formFilter);
    });
    const total = matched.length;
    const items = matched.slice((safePage - 1) * safeLimit, safePage * safeLimit);

    return {
      items,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
      stats,
    };
  }

  /**
   * Return distinct drugClasses, dosage forms, and sourceVersions directly from DB.
   */
  async getFilterOptions({ includeDiscontinued = false } = {}) {
    const where = includeDiscontinued ? {} : { isDiscontinued: false };
    const rows = await prisma.medication.findMany({
      where,
      select: {
        drugClass: true,
        formsAndStrengths: true,
        sourceVersion: true,
      },
    });

    const drugClasses = new Set();
    const forms = new Set();
    const sourceVersions = new Set();

    for (const row of rows) {
      if (row.drugClass) drugClasses.add(row.drugClass);
      if (row.sourceVersion) sourceVersions.add(row.sourceVersion);
      if (Array.isArray(row.formsAndStrengths)) {
        for (const fs of row.formsAndStrengths) {
          if (fs?.form) forms.add(String(fs.form));
        }
      }
    }

    return {
      drugClasses: Array.from(drugClasses).sort((a, b) => a.localeCompare(b)),
      forms: Array.from(forms).sort((a, b) => a.localeCompare(b)),
      sourceVersions: Array.from(sourceVersions).sort((a, b) => a.localeCompare(b)),
    };
  }

  /**
   * Bulk import/update medications into Medication Master (CSV/JSON sync).
   */
  async importMedications(items = [], sourceVersion = 'UAE-SYNC-1.0') {
    let imported = 0;
    for (const item of items) {
      if (!item.genericName || !item.drugClass) continue;
      await prisma.medication.upsert({
        where: {
          genericName_drugClass: {
            genericName: item.genericName.trim(),
            drugClass: item.drugClass.trim(),
          },
        },
        update: {
          brandNames: item.brandNames || [],
          manufacturer: item.manufacturer || null,
          indications: item.indications || [],
          contraindications: item.contraindications || [],
          sideEffects: item.sideEffects || [],
          standardDosages: item.standardDosages || [],
          formsAndStrengths: item.formsAndStrengths || [],
          interactingClasses: item.interactingClasses || [],
          isControlled: Boolean(item.isControlled),
          isDiscontinued: Boolean(item.isDiscontinued),
          edeReference: item.edeReference ? String(item.edeReference).trim() : null,
          ddcCode: item.ddcCode ? String(item.ddcCode).trim() : null,
          ddscCode: item.ddscCode ? String(item.ddscCode).trim() : null,
          routeOfAdministration: item.routeOfAdministration ? String(item.routeOfAdministration).trim() : null,
          restrictionReason: item.restrictionReason ? String(item.restrictionReason).trim() : null,
          sourceVersion,
          syncedAt: new Date(),
        },
        create: {
          genericName: item.genericName.trim(),
          brandNames: item.brandNames || [],
          manufacturer: item.manufacturer || null,
          drugClass: item.drugClass.trim(),
          indications: item.indications || [],
          contraindications: item.contraindications || [],
          sideEffects: item.sideEffects || [],
          standardDosages: item.standardDosages || [],
          formsAndStrengths: item.formsAndStrengths || [],
          interactingClasses: item.interactingClasses || [],
          isControlled: Boolean(item.isControlled),
          isDiscontinued: Boolean(item.isDiscontinued),
          edeReference: item.edeReference ? String(item.edeReference).trim() : null,
          ddcCode: item.ddcCode ? String(item.ddcCode).trim() : null,
          ddscCode: item.ddscCode ? String(item.ddscCode).trim() : null,
          routeOfAdministration: item.routeOfAdministration ? String(item.routeOfAdministration).trim() : null,
          restrictionReason: item.restrictionReason ? String(item.restrictionReason).trim() : null,
          sourceVersion,
        },
      });
      imported += 1;
    }
    return { imported, sourceVersion };
  }

  /**
   * Enforce DHA Telehealth Hard Block on Narcotic/Controlled/Semi-Controlled medications.
   */
  async assertNoControlledMedications(medications = []) {
    if (!Array.isArray(medications) || medications.length === 0) return;

    const controlledDb = await prisma.medication.findMany({
      where: { isControlled: true },
      select: { id: true, genericName: true, brandNames: true },
    });

    const controlledIds = new Set(controlledDb.map((m) => m.id));
    const controlledNames = new Set();
    for (const m of controlledDb) {
      controlledNames.add(m.genericName.toLowerCase());
      for (const b of m.brandNames || []) controlledNames.add(b.toLowerCase());
    }

    const blocked = [];
    for (const item of medications) {
      const nameLower = String(item?.name || '').toLowerCase().trim();
      if (
        item?.isControlled === true ||
        (item?.medicationId && controlledIds.has(item.medicationId)) ||
        controlledNames.has(nameLower)
      ) {
        blocked.push(item?.name || 'Controlled medication');
      }
    }

    if (blocked.length > 0) {
      const err = new Error(
        `Controlled substances cannot be prescribed via teleconsultation under DHA Standards: ${blocked.join(', ')}. Please refer the patient for an in-person visit.`
      );
      err.statusCode = 400;
      throw err;
    }
  }

  /**
   * Check medications against patient allergies, current medications, and chronic conditions.
   * Returns structured CRITICAL (RED), MAJOR (ORANGE), and MODERATE (YELLOW) warnings.
   */
  async checkSafety({ medications = [], allergies = [], currentMedications = [], chronicConditions = [] }) {
    const warnings = [];
    const normalizedAllergies = (Array.isArray(allergies) ? allergies : [allergies])
      .filter(Boolean)
      .map((a) => String(a).toLowerCase().trim());
    const normalizedConditions = (Array.isArray(chronicConditions) ? chronicConditions : [chronicConditions])
      .filter(Boolean)
      .map((c) => String(c).toLowerCase().trim());
    const normalizedCurrent = (Array.isArray(currentMedications) ? currentMedications : [currentMedications])
      .filter(Boolean)
      .map((m) => String(typeof m === 'string' ? m : m?.name || '').toLowerCase().trim())
      .filter(Boolean);

    const medNames = medications.map((m) => String(m?.name || '').trim()).filter(Boolean);
    const dbMeds = medNames.length
      ? await prisma.medication.findMany({
          where: {
            OR: [
              { genericName: { in: medNames, mode: 'insensitive' } },
              ...medNames.map((n) => ({ brandNames: { has: n } })),
            ],
          },
        })
      : [];

    const dbByName = new Map();
    for (const dbMed of dbMeds) {
      dbByName.set(dbMed.genericName.toLowerCase(), dbMed);
      for (const b of dbMed.brandNames || []) {
        dbByName.set(b.toLowerCase(), dbMed);
      }
    }

    const activeItems = medications.map((m) => {
      const key = String(m?.name || '').toLowerCase().trim();
      const dbMed = dbByName.get(key);
      return { input: m, dbMed };
    });

    // 0. DHA Telehealth Hard Block: Narcotic, Controlled & Semi-Controlled substances
    for (const { input, dbMed } of activeItems) {
      if (input?.isControlled || dbMed?.isControlled) {
        warnings.push({
          level: 'CRITICAL',
          type: 'CONTROLLED_SUBSTANCE_PROHIBITED',
          medication: input?.name || dbMed?.genericName,
          title: 'Controlled Substance Prohibited in Telehealth',
          message: `${input?.name || dbMed?.genericName} is a controlled/narcotic medication and cannot be prescribed via teleconsultation under DHA Standards.`,
          recommendation: 'Refer the patient for an in-person consultation.',
        });
      }
    }

    // 1. Drug-Allergy & Drug-Condition contraindication checks
    for (const { input, dbMed } of activeItems) {
      const nameLower = String(input?.name || '').toLowerCase();
      const classLower = (dbMed?.drugClass || '').toLowerCase();

      for (const allergy of normalizedAllergies) {
        if (
          (allergy && nameLower.includes(allergy)) ||
          (allergy && classLower && classLower.includes(allergy)) ||
          (allergy.includes('penicillin') && classLower.includes('penicillin')) ||
          (allergy.includes('sulfa') && classLower.includes('sulfonamide')) ||
          (allergy.includes('nsaid') && classLower.includes('nsaid'))
        ) {
          warnings.push({
            level: 'CRITICAL',
            type: 'DRUG_ALLERGY',
            medication: input.name,
            title: `Allergy Alert: ${input.name}`,
            message: `Patient has a documented allergy matching "${allergy}".`,
            recommendation: 'Select an alternative non-cross-reactive medication.',
          });
        }
      }

      for (const contra of dbMed?.contraindications || []) {
        const contraLower = contra.toLowerCase();
        const matchedCond = normalizedConditions.find(
          (c) => contraLower.includes(c) || c.includes(contraLower)
        );
        if (matchedCond) {
          warnings.push({
            level: 'CRITICAL',
            type: 'DRUG_CONDITION',
            medication: input.name,
            title: `Contraindication: ${input.name}`,
            message: `Contraindicated with patient condition "${matchedCond}" (${contra}).`,
            recommendation: 'Use an alternative therapy or adjust clinical plan.',
          });
        }
      }
    }

    // 2. Drug-Drug interactions (among prescribed meds + current medications)
    const currentDbMeds = normalizedCurrent.length
      ? await prisma.medication.findMany({
          where: { genericName: { in: normalizedCurrent, mode: 'insensitive' } },
        })
      : [];

    const allWithClasses = [
      ...activeItems.map((x) => ({ name: x.input.name, drugClass: x.dbMed?.drugClass || '', interactingClasses: x.dbMed?.interactingClasses || [] })),
      ...currentDbMeds.map((m) => ({ name: `${m.genericName} (Current Med)`, drugClass: m.drugClass, interactingClasses: m.interactingClasses || [] })),
    ];

    const seenPairs = new Set();
    for (let i = 0; i < activeItems.length; i++) {
      const a = allWithClasses[i];
      for (let j = i + 1; j < allWithClasses.length; j++) {
        const b = allWithClasses[j];
        if (!a.drugClass || !b.drugClass) continue;
        const pairKey = [a.name, b.name].sort().join('|');
        if (seenPairs.has(pairKey)) continue;

        const isCritical = CRITICAL_INTERACTING_CLASSES.some(
          ([c1, c2]) => (a.drugClass === c1 && b.drugClass === c2) || (a.drugClass === c2 && b.drugClass === c1)
        );
        const isMajor =
          MAJOR_INTERACTING_CLASSES.some(
            ([c1, c2]) => (a.drugClass === c1 && b.drugClass === c2) || (a.drugClass === c2 && b.drugClass === c1)
          ) ||
          a.interactingClasses.includes(b.drugClass) ||
          b.interactingClasses.includes(a.drugClass);

        if (isCritical) {
          seenPairs.add(pairKey);
          warnings.push({
            level: 'CRITICAL',
            type: 'DRUG_INTERACTION',
            medication: `${a.name} + ${b.name}`,
            title: `Severe Interaction: ${a.name} & ${b.name}`,
            message: `Concurrent use of ${a.drugClass} and ${b.drugClass} carries severe clinical risk.`,
            recommendation: 'Remove or replace one of the interacting medications.',
          });
        } else if (isMajor) {
          seenPairs.add(pairKey);
          warnings.push({
            level: 'MAJOR',
            type: 'DRUG_INTERACTION',
            medication: `${a.name} + ${b.name}`,
            title: `Major Interaction: ${a.name} & ${b.name}`,
            message: `Significant interaction between ${a.drugClass} and ${b.drugClass}.`,
            recommendation: 'Acknowledge with clinical justification or monitor closely.',
          });
        } else if (a.drugClass === b.drugClass && a.name !== b.name) {
          seenPairs.add(pairKey);
          warnings.push({
            level: 'MODERATE',
            type: 'DUPLICATE_CLASS',
            medication: `${a.name} + ${b.name}`,
            title: `Duplicate Therapy Class: ${a.drugClass}`,
            message: `Both ${a.name} and ${b.name} belong to ${a.drugClass}.`,
            recommendation: 'Confirm whether dual therapy in the same class is intended.',
          });
        }
      }
    }

    return {
      hasCritical: warnings.some((w) => w.level === 'CRITICAL'),
      hasMajor: warnings.some((w) => w.level === 'MAJOR'),
      warnings,
    };
  }

  async toggleFavorite(doctorId, medicationId) {
    const existing = await prisma.doctorFavoriteMedication.findUnique({
      where: { doctorId_medicationId: { doctorId, medicationId } },
    });
    if (existing) {
      await prisma.doctorFavoriteMedication.delete({ where: { id: existing.id } });
      return { isFavorite: false };
    }
    await prisma.doctorFavoriteMedication.create({ data: { doctorId, medicationId } });
    return { isFavorite: true };
  }

  async getFavorites(doctorId) {
    const favs = await prisma.doctorFavoriteMedication.findMany({ where: { doctorId } });
    const ids = favs.map((f) => f.medicationId);
    if (ids.length === 0) return [];
    const meds = await prisma.medication.findMany({ where: { id: { in: ids }, isDiscontinued: false } });
    return meds.map((m) => ({ ...m, isFavorite: true }));
  }
}

module.exports = new MedicationService();
