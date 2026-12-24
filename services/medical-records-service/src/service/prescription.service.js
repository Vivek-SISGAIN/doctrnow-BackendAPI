const prisma = require('../prisma/prisma');
const prescriptionDocumentService = require('./prescription-document.service');
const prescriptionPdfService = require('./prescription-pdf.service');
const prescriptionNotificationService = require('./prescription-notification.service');
const s3Service = require('./s3.service');
const medicationService = require('./medication.service');

class PrescriptionService {
  /**
   * Generate unique RX ID
   */
  generateRxId() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const random = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    return `RX-${year}-${month}${day}-${random}`;
  }

  async logAuditEvent({ prescriptionId, rxId, actorId = null, actorRole = null, action, details = null }) {
    try {
      if (!prisma.prescriptionAuditLog?.create) return null;
      return await prisma.prescriptionAuditLog.create({
        data: {
          prescriptionId,
          rxId: rxId || '',
          actorId: actorId || null,
          actorRole: actorRole || null,
          action,
          details,
        },
      });
    } catch (err) {
      console.warn('[PrescriptionService] Failed to write audit log:', err?.message || err);
      return null;
    }
  }

  async getAuditLogs(prescriptionId) {
    if (!prisma.prescriptionAuditLog?.findMany) return [];
    return prisma.prescriptionAuditLog.findMany({
      where: { prescriptionId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Publicly verify prescription authenticity by RX ID (for QR code scanning, FSD p. 45).
   * Returns sanitized details without exposing private clinical notes or full contact info.
   */
  async verifyByRxId(rxId) {
    const cleanRxId = String(rxId || '').trim();
    if (!cleanRxId) {
      return { valid: false, status: 'NOT_FOUND', rxId: '' };
    }

    const prescription = await prisma.prescription.findUnique({
      where: { rxId: cleanRxId },
      include: {
        medications: { orderBy: { sortOrder: 'asc' } },
      },
    });

    if (!prescription) {
      return { valid: false, status: 'NOT_FOUND', rxId: cleanRxId };
    }

    if (prescription.lifecycle === 'DRAFT') {
      return {
        valid: false,
        status: 'UNSIGNED_DRAFT',
        rxId: prescription.rxId,
        message: 'This prescription has not been signed or issued yet.',
      };
    }

    let latestRxId = null;
    if (prescription.isArchived) {
      const rootId = prescription.parentPrescriptionId || prescription.id;
      const latest = await prisma.prescription.findFirst({
        where: {
          OR: [{ id: rootId }, { parentPrescriptionId: rootId }],
          isArchived: false,
        },
        orderBy: { version: 'desc' },
        select: { rxId: true },
      });
      latestRxId = latest?.rxId || null;
    }

    let doctorName = 'Licensed Physician';
    let doctorSpecialty = '';
    let doctorLicense = '';
    let facilityName = 'DoctrNow Healthcare';
    let facilityLicense = '';
    let patientMasked = 'Verified Patient';
    let patientMrn = '';

    try {
      const docModel = await prescriptionDocumentService.buildDocumentModel(prescription.id);
      doctorName = docModel?.doctor?.name || doctorName;
      doctorSpecialty = docModel?.doctor?.specialty || '';
      doctorLicense = docModel?.doctor?.license || '';
      facilityName = docModel?.facility?.name || facilityName;
      facilityLicense = docModel?.facility?.license || '';
      patientMrn = docModel?.patient?.mrn || '';
      const rawName = String(docModel?.patient?.patient || '').trim();
      if (rawName) {
        patientMasked = rawName
          .split(/\s+/)
          .map((part) => (part.length <= 1 ? part : `${part[0]}${'*'.repeat(Math.min(part.length - 1, 4))}`))
          .join(' ');
      }
    } catch {
      // Fallback to basic metadata if profile/facility lookup is temporarily unavailable
    }

    await this.logAuditEvent({
      prescriptionId: prescription.id,
      rxId: prescription.rxId,
      actorRole: 'PHARMACY_QR',
      action: 'QR_VERIFY',
      details: { isArchived: Boolean(prescription.isArchived) },
    });

    return {
      valid: !prescription.isArchived,
      status: prescription.isArchived ? 'ARCHIVED_SUPERSEDED' : 'ACTIVE',
      rxId: prescription.rxId,
      version: prescription.version || 1,
      isArchived: Boolean(prescription.isArchived),
      latestRxId,
      lifecycle: prescription.lifecycle,
      signedAt: prescription.signedAt,
      createdAt: prescription.createdAt,
      doctor: {
        name: doctorName,
        specialty: doctorSpecialty,
        license: doctorLicense,
      },
      facility: {
        name: facilityName,
        license: facilityLicense,
      },
      patient: {
        maskedName: patientMasked,
        mrn: patientMrn,
      },
      medications: (prescription.medications || []).map((m) => ({
        name: m.name,
        strength: m.strength,
        type: m.type || null,
        route: m.route || null,
        dosage: m.dosage,
        frequency: m.frequency,
        duration: m.duration,
        timing: m.timing || null,
        totalQuantity: m.totalQuantity ?? null,
        isControlled: Boolean(m.isControlled),
      })),
    };
  }

  /**
   * Create a new prescription.
   * data.doctorId = auth User id of the doctor (same as JWT sub), not profile Doctor record id.
   */
  async create(data) {
    await medicationService.assertNoControlledMedications(data.medications);
    const rxId = this.generateRxId();

    const prescription = await prisma.prescription.create({
      data: {
        appointmentId: data.appointmentId,
        consultationId: data.consultationId,
        patientId: data.patientId,
        doctorId: data.doctorId,
        rxId,
        diagnosis: data.diagnosis,
        icd10Code: data.icd10Code || null,
        secondaryDiagnoses: data.secondaryDiagnoses || [],
        clinicalNotes: data.clinicalNotes || null,
        followUpDays: data.followUpDays ?? null,
        recommendedTests: data.recommendedTests || [],
        medicalCertificate: data.medicalCertificate || null,
        version: data.version || 1,
        parentPrescriptionId: data.parentPrescriptionId || null,
        revisionReason: data.revisionReason || null,
        lifecycle: 'DRAFT',
        medications: {
          create: (data.medications || []).map((m, idx) => ({
            ...m,
            medicationId: m.medicationId || null,
            sortOrder: m.sortOrder ?? idx,
          })),
        },
        precautions: {
          create: (data.precautions || []).map(text => ({ text }))
        },
        dietRecommendations: {
          create: (data.dietRecommendations || []).map(text => ({ text }))
        }
      },
      include: {
        medications: true,
        precautions: true,
        dietRecommendations: true
      }
    });

    await this.logAuditEvent({
      prescriptionId: prescription.id,
      rxId: prescription.rxId,
      actorId: data.doctorId,
      actorRole: 'DOCTOR',
      action: 'CREATE',
      details: {
        diagnosis: prescription.diagnosis || null,
        medicationsCount: prescription.medications?.length || 0,
      },
    });

    return prescription;
  }

  /**
   * Find prescription by ID
   */
  async findById(id) {
    const prescription = await prisma.prescription.findUnique({
      where: { id },
      include: {
        medications: true,
        precautions: true,
        dietRecommendations: true
      }
    });

    return prescription;
  }

  /**
   * Find prescription by RX ID
   */
  async findByRxId(rxId) {
    const prescription = await prisma.prescription.findUnique({
      where: { rxId },
      include: {
        medications: true,
        precautions: true,
        dietRecommendations: true
      }
    });

    await this.logAuditEvent({
      prescriptionId: prescription.id,
      rxId: prescription.rxId,
      actorId: data.doctorId,
      actorRole: 'DOCTOR',
      action: 'CREATE',
      details: {
        diagnosis: prescription.diagnosis || null,
        medicationsCount: prescription.medications?.length || 0,
      },
    });

    return prescription;
  }

  /**
   * Find prescriptions by patient ID
   */
  async findByPatientId(patientId, filters = {}) {
    const { lifecycle, page = 1, limit = 20, search, startDate, endDate } = filters;
    const skip = (page - 1) * limit;

    const where = { patientId, isArchived: false };
    if (lifecycle) {
      where.lifecycle = lifecycle;
    }

    if (search) {
      where.OR = [
        { rxId: { contains: search, mode: 'insensitive' } },
        { diagnosis: { contains: search, mode: 'insensitive' } }
      ];
    }

    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }

    const [prescriptions, total] = await Promise.all([
      prisma.prescription.findMany({
        where,
        include: {
          medications: true,
          precautions: true,
          dietRecommendations: true
        },
        skip,
        take: parseInt(limit, 10),
        orderBy: {
          createdAt: 'desc'
        }
      }),
      prisma.prescription.count({ where })
    ]);

    return {
      prescriptions,
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Count prescriptions by doctor ID (for dashboard stats).
   * doctorId = auth User id of the doctor (JWT sub / user.id from doctor portal).
   */
  async countByDoctorId(doctorId, filters = {}) {
    const where = { doctorId, isArchived: false };
    if (filters.lifecycle) {
      where.lifecycle = filters.lifecycle;
    }
    return prisma.prescription.count({ where });
  }

  /**
   * Find prescriptions by doctor ID.
   * doctorId = auth User id of the doctor (JWT sub / user.id from doctor portal), not profile Doctor record id.
   */
  async findByDoctorId(doctorId, filters = {}) {
    const { lifecycle, page = 1, limit = 20 } = filters;
    const skip = (page - 1) * limit;

    const where = { doctorId, isArchived: false };
    if (lifecycle) {
      where.lifecycle = lifecycle;
    }

    const [prescriptions, total] = await Promise.all([
      prisma.prescription.findMany({
        where,
        include: {
          medications: true,
          precautions: true,
          dietRecommendations: true
        },
        skip,
        take: parseInt(limit, 10),
        orderBy: {
          createdAt: 'desc'
        }
      }),
      prisma.prescription.count({ where })
    ]);

    return {
      prescriptions,
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Update prescription
   */
  async update(id, data) {
    const prescription = await prisma.prescription.findUnique({
      where: { id }
    });

    if (!prescription) {
      throw new Error('Prescription not found');
    }

    if (Array.isArray(data.medications)) {
      await medicationService.assertNoControlledMedications(data.medications);
    }

    // Update medications if provided
    if (data.medications) {
      // Delete existing medications
      await prisma.prescriptionMedication.deleteMany({
        where: { prescriptionId: id }
      });
      // Create new medications
      await prisma.prescriptionMedication.createMany({
        data: data.medications.map(med => ({
          prescriptionId: id,
          ...med
        }))
      });
    }

    // Update precautions if provided
    if (data.precautions) {
      await prisma.prescriptionPrecaution.deleteMany({
        where: { prescriptionId: id }
      });
      await prisma.prescriptionPrecaution.createMany({
        data: data.precautions.map(text => ({
          prescriptionId: id,
          text
        }))
      });
    }

    // Update diet recommendations if provided
    if (data.dietRecommendations) {
      await prisma.prescriptionDiet.deleteMany({
        where: { prescriptionId: id }
      });
      await prisma.prescriptionDiet.createMany({
        data: data.dietRecommendations.map(text => ({
          prescriptionId: id,
          text
        }))
      });
    }

    // Update prescription fields
    const updateData = {};
    if (data.diagnosis !== undefined) updateData.diagnosis = data.diagnosis;
    if (data.icd10Code !== undefined) updateData.icd10Code = data.icd10Code;
    if (data.secondaryDiagnoses !== undefined) updateData.secondaryDiagnoses = data.secondaryDiagnoses;
    if (data.clinicalNotes !== undefined) updateData.clinicalNotes = data.clinicalNotes;
    if (data.followUpDays !== undefined) updateData.followUpDays = data.followUpDays;
    if (data.recommendedTests !== undefined) updateData.recommendedTests = data.recommendedTests;
    if (data.medicalCertificate !== undefined) updateData.medicalCertificate = data.medicalCertificate;
    if (data.lifecycle !== undefined) updateData.lifecycle = data.lifecycle;
    if (data.signedAt !== undefined) updateData.signedAt = data.signedAt;
    if (data.sentAt !== undefined) updateData.sentAt = data.sentAt;
    if (data.viewedAt !== undefined) updateData.viewedAt = data.viewedAt;

    const updated = await prisma.prescription.update({
      where: { id },
      data: updateData,
      include: {
        medications: true,
        precautions: true,
        dietRecommendations: true
      }
    });

    await this.logAuditEvent({
      prescriptionId: updated.id,
      rxId: updated.rxId,
      actorId: updated.doctorId,
      actorRole: 'DOCTOR',
      action: 'UPDATE',
      details: { fields: Object.keys(updateData) },
    });

    return updated;
  }

  /**
   * Sign prescription (DRAFT → SIGNED)
   */
  async sign(id) {
    const prescription = await prisma.prescription.findUnique({
      where: { id }
    });

    if (!prescription) {
      throw new Error('Prescription not found');
    }

    if (prescription.lifecycle !== 'DRAFT') {
      throw new Error('Only draft prescriptions can be signed');
    }

    const signed = await prisma.prescription.update({
      where: { id },
      data: {
        lifecycle: 'SIGNED',
        signedAt: new Date()
      },
      include: {
        medications: true,
        precautions: true,
        dietRecommendations: true
      }
    });

    await this.logAuditEvent({
      prescriptionId: signed.id,
      rxId: signed.rxId,
      actorId: signed.doctorId,
      actorRole: 'DOCTOR',
      action: 'SIGN',
    });

    return signed;
  }

  /**
   * Send prescription (SIGNED → SENT)
   */
  async send(id) {
    console.log(`[PrescriptionService] Entering send method for prescription ID: ${id}`);
    const prescription = await prisma.prescription.findUnique({
      where: { id }
    });

    if (!prescription) {
      console.error(`[PrescriptionService] Send failed: Prescription ${id} not found`);
      throw new Error('Prescription not found');
    }

    if (prescription.lifecycle !== 'SIGNED') {
      console.warn(`[PrescriptionService] Send skipped: Prescription ${id} is in ${prescription.lifecycle} state, not SIGNED`);
      throw new Error('Only signed prescriptions can be sent');
    }

    console.log(`[PrescriptionService] Building document model for prescription ${id}...`);
    const documentModel = await prescriptionDocumentService.buildDocumentModel(id);
    console.log(`[PrescriptionService] Document model built successfully for Rx ${documentModel.prescription.rxId}`);

    console.log(`[PrescriptionService] Generating PDF buffer for Rx ${documentModel.prescription.rxId}...`);
    const pdfBuffer = await prescriptionPdfService.generate(documentModel);
    console.log(`[PrescriptionService] PDF buffer generated (${pdfBuffer.length} bytes)`);

    console.log(`[PrescriptionService] Uploading PDF to S3 for Rx ${documentModel.prescription.rxId}...`);
    let s3Key = null;
    try {
      s3Key = await s3Service.uploadPdf(documentModel.prescription.rxId, pdfBuffer);
    } catch (uploadObjErr) {
      console.error(`[PrescriptionService] S3 Upload failed but continuing:`, uploadObjErr);
    }

    const emailEnabled = String(process.env.PRESCRIPTION_EMAIL_ENABLED || 'false').trim().toLowerCase() === 'true';
    console.log(`[PrescriptionService] Prescription email enabled: ${emailEnabled}`);

    if (emailEnabled) {
      if (!documentModel.patient.email) {
        console.error(`[PrescriptionService] Send failed: Patient email is missing for Rx ${documentModel.prescription.rxId}`);
        throw new Error('Patient email is missing; cannot send prescription email');
      }

      console.log(`[PrescriptionService] Calling notification service (background) for Rx ${documentModel.prescription.rxId}`);
      // Fire and forget (don't await) to prevent Gateway timeout
      prescriptionNotificationService.sendPrescriptionEmail({
        to: documentModel.patient.email,
        patientName: documentModel.patient.patient,
        doctorName: documentModel.doctor.name,
        facilityName: documentModel.facility.name,
        rxId: documentModel.prescription.rxId,
        pdfBuffer,
      }).catch(err => {
        console.error(`[PrescriptionService] Background notification failed for Rx ${documentModel.prescription.rxId}:`, err);
      });
      console.log(`[PrescriptionService] Notification triggered for Rx ${documentModel.prescription.rxId}`);
    } else {
      console.log('[PrescriptionService] Prescription email skipped because PRESCRIPTION_EMAIL_ENABLED=false', {
        prescriptionId: id,
        patientId: prescription.patientId,
      });
    }

    // Always send In-App Notification regardless of email settings
    prescriptionNotificationService.sendPrescriptionInAppNotification({
      userId: prescription.patientId,
      patientName: documentModel.patient.patient,
      doctorName: documentModel.doctor.name,
      rxId: documentModel.prescription.rxId,
    }).catch(err => {
      console.error(`[PrescriptionService] In-App notification failed for Rx ${documentModel.prescription.rxId}:`, err);
    });

    console.log(`[PrescriptionService] Updating prescription ${id} status to SENT...`);
    
    // Build update data, conditionally add s3Key
    const updateData = {
      lifecycle: 'SENT',
      sentAt: new Date()
    };
    
    if (s3Key) {
      updateData.s3Key = s3Key;
    }

    const sent = await prisma.prescription.update({
      where: { id },
      data: updateData,
      include: {
        medications: true,
        precautions: true,
        dietRecommendations: true
      }
    });

    await this.logAuditEvent({
      prescriptionId: sent.id,
      rxId: sent.rxId,
      actorId: sent.doctorId,
      actorRole: 'DOCTOR',
      action: 'SEND',
      details: { s3Key: sent.s3Key || null },
    });

    return sent;
  }

  /**
   * Mark prescription as viewed (SENT → VIEWED)
   */
  async markAsViewed(id) {
    const prescription = await prisma.prescription.findUnique({
      where: { id }
    });

    if (!prescription) {
      throw new Error('Prescription not found');
    }

    if (prescription.lifecycle !== 'SENT') {
      throw new Error('Only sent prescriptions can be marked as viewed');
    }

    return await prisma.prescription.update({
      where: { id },
      data: {
        lifecycle: 'VIEWED',
        viewedAt: new Date()
      },
      include: {
        medications: true,
        precautions: true,
        dietRecommendations: true
      }
    });
  }

  /**
   * Delete prescription
   */
  async delete(id) {
    const prescription = await prisma.prescription.findUnique({
      where: { id }
    });

    if (!prescription) {
      throw new Error('Prescription not found');
    }

    await prisma.prescription.delete({
      where: { id }
    });

    return { message: 'Prescription deleted successfully' };
  }

  /**
   * Find prescriptions by a list of appointment IDs
   */
  async findByAppointmentIds(appointmentIds) {
    if (!appointmentIds || appointmentIds.length === 0) return {};

    const prescriptions = await prisma.prescription.findMany({
      where: {
        appointmentId: { in: appointmentIds },
        isArchived: false,
        lifecycle: { not: 'DRAFT' } // we only expose finalized prescriptions with S3 keys typically
      },
      select: {
        id: true,
        appointmentId: true,
        lifecycle: true,
        s3Key: true,
        createdAt: true,
        rxId: true,
        diagnosis: true
      }
    });

    const map = {};
    for (const rx of prescriptions) {
      if (rx.appointmentId) {
        map[rx.appointmentId] = rx;
      }
    }
    return map;
  }

  /**
   * Revise a finalized prescription (FSD Section 5.4: v1 -> v2, archive previous, notify patient).
   */
  async revise(id, data, actorDoctorId) {
    const existing = await prisma.prescription.findUnique({
      where: { id },
      include: { medications: true, precautions: true, dietRecommendations: true },
    });

    if (!existing) {
      throw new Error('Prescription not found');
    }

    await medicationService.assertNoControlledMedications(data.medications);
    if (existing.lifecycle === 'DRAFT') {
      throw new Error('Draft prescriptions can be edited directly without revising');
    }
    if (existing.isArchived) {
      throw new Error('Cannot revise an already archived prescription version');
    }

    const nextVersion = (existing.version || 1) + 1;
    const rxId = `${existing.rxId.replace(/-V\d+$/, '')}-V${nextVersion}`;

    const revised = await prisma.$transaction(async (tx) => {
      await tx.prescription.update({
        where: { id: existing.id },
        data: { isArchived: true },
      });

      return tx.prescription.create({
        data: {
          appointmentId: existing.appointmentId,
          consultationId: existing.consultationId,
          patientId: existing.patientId,
          doctorId: actorDoctorId || existing.doctorId,
          rxId,
          diagnosis: data.diagnosis ?? existing.diagnosis,
          icd10Code: data.icd10Code !== undefined ? data.icd10Code : existing.icd10Code,
          secondaryDiagnoses: data.secondaryDiagnoses ?? existing.secondaryDiagnoses,
          clinicalNotes: data.clinicalNotes !== undefined ? data.clinicalNotes : existing.clinicalNotes,
          followUpDays: data.followUpDays !== undefined ? data.followUpDays : existing.followUpDays,
          recommendedTests: data.recommendedTests ?? existing.recommendedTests,
          medicalCertificate: data.medicalCertificate !== undefined ? data.medicalCertificate : existing.medicalCertificate,
          version: nextVersion,
          parentPrescriptionId: existing.parentPrescriptionId || existing.id,
          revisionReason: data.revisionReason,
          lifecycle: 'SIGNED',
          signedAt: new Date(),
          medications: {
            create: (data.medications || []).map((m, idx) => ({
              ...m,
              medicationId: m.medicationId || null,
              sortOrder: m.sortOrder ?? idx,
            })),
          },
          precautions: {
            create: (data.precautions || []).map((text) => ({ text })),
          },
          dietRecommendations: {
            create: (data.dietRecommendations || []).map((text) => ({ text })),
          },
        },
        include: {
          medications: true,
          precautions: true,
          dietRecommendations: true,
        },
      });
    });

    await this.logAuditEvent({
      prescriptionId: existing.id,
      rxId: existing.rxId,
      actorId: actorDoctorId || existing.doctorId,
      actorRole: 'DOCTOR',
      action: 'REVISE',
      details: {
        newPrescriptionId: revised.id,
        newRxId: revised.rxId,
        newVersion: revised.version,
        revisionReason: data.revisionReason,
      },
    });

    // Generate & send revised prescription
    return this.send(revised.id);
  }

  /**
   * Email a finalized prescription PDF directly to a pharmacy or patient-chosen email (FSD Section 4.9).
   */
  async emailToPharmacy(id, { recipientEmail, pharmacyName }) {
    const prescription = await prisma.prescription.findUnique({ where: { id } });
    if (!prescription) {
      throw new Error('Prescription not found');
    }

    if (prescription.lifecycle === 'DRAFT') {
      throw new Error('Cannot email an unsigned draft prescription');
    }

    const documentModel = await prescriptionDocumentService.buildDocumentModel(id);
    const pdfBuffer = await prescriptionPdfService.generate(documentModel);

    await prescriptionNotificationService.sendPrescriptionEmail({
      to: recipientEmail,
      patientName: documentModel.patient.patient,
      doctorName: documentModel.doctor.name,
      facilityName: pharmacyName ? `${documentModel.facility.name} (Shared with ${pharmacyName})` : documentModel.facility.name,
      rxId: documentModel.prescription.rxId,
      pdfBuffer,
    });

    await this.logAuditEvent({
      prescriptionId: prescription.id,
      rxId: prescription.rxId,
      actorId: prescription.patientId,
      actorRole: 'PATIENT',
      action: 'EMAIL_PHARMACY',
      details: { recipientEmail, pharmacyName: pharmacyName || null },
    });

    return { sent: true, recipientEmail, rxId: prescription.rxId };
  }

  /**
   * Generate optional Medical Certificate PDF buffer for a prescription (FSD Section 5.4).
   */
  async generateMedicalCertificatePdf(id) {
    const prescription = await prisma.prescription.findUnique({ where: { id } });
    if (!prescription) throw new Error('Prescription not found');
    const cert = prescription.medicalCertificate;
    if (!cert || !cert.issued) {
      throw new Error('No medical certificate was issued for this prescription');
    }
    const documentModel = await prescriptionDocumentService.buildDocumentModel(id);
    const buffer = await prescriptionPdfService.generateMedicalCertificate(documentModel, cert);

    await this.logAuditEvent({
      prescriptionId: prescription.id,
      rxId: prescription.rxId,
      action: 'MED_CERT_PDF',
    });

    return { buffer, rxId: prescription.rxId };
  }

  async createTemplate(doctorId, data) {
    return prisma.prescriptionTemplate.create({
      data: {
        doctorId,
        name: data.name,
        diagnosis: data.diagnosis || null,
        icd10Code: data.icd10Code || null,
        medications: data.medications || [],
        precautions: data.precautions || [],
        dietRecommendations: data.dietRecommendations || [],
        followUpDays: data.followUpDays ?? null,
        recommendedTests: data.recommendedTests || [],
      },
    });
  }

  async listTemplates(doctorId) {
    return prisma.prescriptionTemplate.findMany({
      where: { doctorId },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async deleteTemplate(doctorId, templateId) {
    const existing = await prisma.prescriptionTemplate.findFirst({
      where: { id: templateId, doctorId },
    });
    if (!existing) throw new Error('Template not found');
    await prisma.prescriptionTemplate.delete({ where: { id: templateId } });
    return { deleted: true };
  }

  async getDoctorAnalytics(doctorId) {
    const prescriptions = await prisma.prescription.findMany({
      where: { doctorId, isArchived: false },
      include: { medications: true },
      orderBy: { createdAt: 'desc' },
    });

    const totalPrescriptions = prescriptions.length;
    const totalMeds = prescriptions.reduce((sum, p) => sum + p.medications.length, 0);
    const avgMedicationsPerPrescription = totalPrescriptions > 0
      ? Math.round((totalMeds / totalPrescriptions) * 10) / 10
      : 0;

    const medCounts = new Map();
    const monthlyCounts = new Map();
    let overrideWarningsCount = 0;

    for (const p of prescriptions) {
      const monthKey = p.createdAt.toISOString().slice(0, 7);
      monthlyCounts.set(monthKey, (monthlyCounts.get(monthKey) || 0) + 1);
      for (const m of p.medications) {
        medCounts.set(m.name, (medCounts.get(m.name) || 0) + 1);
        if (m.interactionOverrideNote) overrideWarningsCount += 1;
      }
    }

    const mostPrescribedMedications = Array.from(medCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const monthlyFrequency = Array.from(monthlyCounts.entries())
      .map(([month, count]) => ({ month, count }))
      .sort((a, b) => a.month.localeCompare(b.month));

    return {
      totalPrescriptions,
      avgMedicationsPerPrescription,
      overrideWarningsCount,
      mostPrescribedMedications,
      monthlyFrequency,
    };
  }
}

module.exports = new PrescriptionService();
