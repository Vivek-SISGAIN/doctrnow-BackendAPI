const prisma = require('../prisma/prisma');

class InsuranceProviderService {
  /**
   * Find provider by unique-ish fields
   * (email / phone / providerName)
   */
  findByUniqueFields({ hospitalId, providerName, contactEmail, contactPhone }) {
    const orClauses = [
      providerName && { providerName },
      contactEmail && { contactEmail },
      contactPhone && { contactPhone }
    ].filter(Boolean);
    if (orClauses.length === 0) return null;

    return prisma.insuranceProvider.findFirst({
      where: {
        ...(hospitalId ? { hospitalId } : {}),
        OR: orClauses
      }
    });
  }

  /**
   * Create Insurance Provider
   */
  async create(data) {
    // 1️⃣ Check for duplicates within the same hospital
    const existingProvider = await this.findByUniqueFields({
      hospitalId: data.hospitalId || null,
      providerName: data.providerName,
      contactEmail: data.contactEmail,
      contactPhone: data.contactPhone
    });

    if (existingProvider) {
      throw new Error('Insurance Provider already exists with given name / email / phone');
    }

    // 2️⃣ Create provider
    return prisma.insuranceProvider.create({
      data: {
        hospitalId: data.hospitalId || null,
        providerName: data.providerName,
        providerType: data.providerType,

        contactEmail: data.contactEmail,
        contactPhone: data.contactPhone || null,
        website: data.website || null,

        networkType: data.networkType,
        claimSubmissionMethod: data.claimSubmissionMethod,

        avgProcessingDays: data.avgProcessingDays || null,
        address: data.address || null,

        supportedServices: (data.supportedServices && data.supportedServices.length > 0)
          ? data.supportedServices
          : ['CONSULTATION'],
        note: data.note || null,
        isActive: data.isActive !== undefined ? Boolean(data.isActive) : true
      }
    });
  }

  /**
   * Build where clause for filtering & search
   */
  buildWhereClause({ hospitalId, search, providerType, networkType, supportedService, isActive }) {
    const where = {};

    if (hospitalId) {
      where.hospitalId = hospitalId;
    }

    if (isActive !== undefined && isActive !== '') {
      where.isActive = isActive === true || isActive === 'true';
    }

    if (search) {
      where.OR = [
        { providerName: { contains: search, mode: 'insensitive' } },
        { contactEmail: { contains: search, mode: 'insensitive' } }
      ];
    }

    if (providerType) {
      where.providerType = providerType;
    }

    if (networkType) {
      where.networkType = networkType;
    }

    if (supportedService) {
      where.supportedServices = { has: supportedService };
    }

    return where;
  }

  /**
   * Find provider by ID
   */
  findById(id) {
    return prisma.insuranceProvider.findUnique({
      where: { id }
    });
  }

  /**
   * Find all providers
   */
  findAll(filters = {}) {
    return prisma.insuranceProvider.findMany({
      where: this.buildWhereClause(filters),
      orderBy: { createdAt: 'desc' }
    });
  }

  /**
   * Check conflicts while updating
   */
  findConflictingProvider(id, { hospitalId, providerName, contactEmail, contactPhone }) {
    const orClauses = [
      providerName && { providerName },
      contactEmail && { contactEmail },
      contactPhone && { contactPhone }
    ].filter(Boolean);
    if (orClauses.length === 0) {
      return null;
    }

    return prisma.insuranceProvider.findFirst({
      where: {
        AND: [
          { id: { not: id } },
          ...(hospitalId ? [{ hospitalId }] : []),
          { OR: orClauses }
        ]
      }
    });
  }

  /**
   * Update provider
   */
  async update(id, data, hospitalId = null) {
    const conflict = await this.findConflictingProvider(id, {
      hospitalId,
      providerName: data.providerName,
      contactEmail: data.contactEmail,
      contactPhone: data.contactPhone
    });

    if (conflict) {
      throw new Error('Another Insurance Provider already exists with given name / email / phone');
    }

    return prisma.insuranceProvider.update({
      where: { id },
      data
    });
  }

  /**
   * Delete provider
   */
  delete(id) {
    return prisma.insuranceProvider.delete({
      where: { id }
    });
  }
}

module.exports = new InsuranceProviderService();
