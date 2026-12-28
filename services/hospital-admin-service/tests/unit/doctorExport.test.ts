import axios from 'axios';
import express from 'express';
import request from 'supertest';
import { exportDoctors } from '../../src/controllers/doctorExport.controller';
import { asyncHandler } from '../../src/utils/asyncHandler';

jest.mock('axios');
const get = jest.mocked(axios.get);

const app = express().use(express.json()).post('/api/doctors/export', asyncHandler(exportDoctors));
const admin = { userId: 'admin-a', hospitalId: 'hospital-a', subRole: 'ADMIN', permissions: ['reports'] };
const doctor = {
  id: 'doctor-a',
  fullName: '=Name, "Quoted"',
  primarySpecialization: 'Cardiology',
  availabilityStatus: 'BUSY',
  schedule: {
    Monday: { slots: [{ startTime: '09:00:00', endTime: '12:00:00' }, { startTime: '14:00', endTime: '16:00' }] },
    tuesday: { from: '10:00', to: '13:00' },
    sunday: { enabled: false, from: '08:00', to: '09:00' },
  },
};

const post = (body: object, role = 'HOSPITAL_ADMIN') => request(app)
  .post('/api/doctors/export')
  .set('x-user-id', admin.userId)
  .set('x-user-role', role)
  .set('Authorization', 'Bearer test')
  .set('x-hospital-id', 'hospital-b')
  .send(body);

beforeEach(() => get.mockReset());

test('downloads selected fields from the admin hospital and formats both schedule types', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ ...doctor, id: `doctor-${index}` }));
  get.mockResolvedValueOnce({ data: { data: admin } })
    .mockResolvedValueOnce({ data: { data: firstPage, pagination: { total: 101 } } })
    .mockResolvedValueOnce({ data: { data: [doctor], pagination: { total: 101 } } });

  const response = await post({ fields: ['name', 'availability'] }).expect(200);

  expect(get).toHaveBeenNthCalledWith(2, expect.stringMatching(/\/doctors\/hospital\/hospital-a$/),
    expect.objectContaining({ params: { page: 1, limit: 100, sortBy: 'name' } }));
  expect(get).toHaveBeenNthCalledWith(3, expect.stringMatching(/\/doctors\/hospital\/hospital-a$/),
    expect.objectContaining({ params: { page: 2, limit: 100, sortBy: 'name' } }));
  expect(response.headers['content-type']).toMatch(/^text\/csv/);
  expect(response.headers['content-disposition']).toMatch(/attachment; filename="doctor-report.csv"/);
  expect(response.headers['cache-control']).toBe('no-store');
  const lines = response.text.trim().split('\r\n');
  expect(lines).toHaveLength(102);
  expect(lines[0]).toBe('"Name","Current Status","Scheduled Hours (Dubai time)"');
  expect(lines[1]).toBe('"\'=Name, ""Quoted""","Busy","Monday 09:00–12:00, 14:00–16:00; Tuesday 10:00–13:00"');
});

test('exports each requested onboarding detail as a separate CSV column', async () => {
  get.mockResolvedValueOnce({ data: { data: admin } }).mockResolvedValueOnce({ data: {
    data: [{
      ...doctor,
      email: 'doctor@example.invalid',
      mobile: '+971500000000',
      gender: 'FEMALE',
      nationality: 'UAE',
      subSpecialization: 'Interventional Cardiology',
      licenseNumber: 'LIC-123',
      licenseType: 'DHA',
      licenseExpiry: '2030-06-30T20:00:00.000Z',
      yearsOfExperience: 0,
      educationDetails: [{
        degreeType: 'MD', specialization: 'Cardiology', universityName: 'Example University',
        universityCountry: 'UAE', completionYear: '2010',
      }],
      experienceDetails: JSON.stringify([{
        role: 'Consultant', facilityName: 'Example Hospital', facilityType: 'Hospital', city: 'Dubai', country: 'UAE',
      }]),
      languagesSpoken: ['Arabic', 'English'],
      servicesOffered: ['Cardiac screening'],
      certifications: ['BLS'],
      professionalMemberships: ['Example Society'],
      professionalBio: 'Cardiologist, educator',
      videoConsultationFee: '225.50',
      phoneConsultationFee: 150,
      followUpFee: '0',
      emiratesId: 'private-id',
      documents: { passport: { url: 'private-link' } },
    }],
    pagination: { total: 1 },
  } });
  const fields = [
    'email', 'mobile', 'gender', 'nationality', 'subSpecialization', 'licenseNumber', 'licenseType',
    'licenseExpiry', 'yearsOfExperience', 'education', 'workHistory', 'languages', 'services',
    'certifications', 'memberships', 'bio', 'videoConsultationFee', 'phoneConsultationFee', 'followUpFee',
  ];

  const response = await post({ fields }).expect(200);
  const [header, row] = response.text.trim().split('\r\n');
  expect(header).toBe([
    'Email', 'Mobile Number', 'Gender', 'Nationality', 'Subspecialization', 'License Number', 'License Type',
    'License Expiry', 'Years of Experience', 'Education', 'Work History', 'Languages', 'Services',
    'Certifications', 'Memberships', 'Professional Bio', 'Video Consultation Fee (AED)',
    'Phone Consultation Fee (AED)', 'Follow-up Consultation Fee (AED)',
  ].map((value) => `"${value}"`).join(','));
  expect(row).toBe([
    'doctor@example.invalid', "'+971500000000", 'FEMALE', 'UAE', 'Interventional Cardiology',
    'LIC-123', 'DHA', '2030-07-01', '0', 'MD, Cardiology, Example University, UAE, 2010',
    'Consultant, Example Hospital, Hospital, Dubai, UAE', 'Arabic; English', 'Cardiac screening',
    'BLS', 'Example Society', 'Cardiologist, educator', '225.50', '150', '0',
  ].map((value) => `"${value}"`).join(','));
});

test('formats legacy education and leaves missing optional values blank', async () => {
  get.mockResolvedValueOnce({ data: { data: admin } }).mockResolvedValueOnce({ data: {
    data: [{
      ...doctor,
      medicalDegree: '["MD","PhD"]',
      university: '["First University","Second University"]',
      experienceDetails: 'Previously a clinic director',
      subSpecialization: null,
    }],
    pagination: { total: 1 },
  } });
  const response = await post({ fields: ['education', 'workHistory', 'subSpecialization', 'phoneConsultationFee'] }).expect(200);
  expect(response.text.trim().split('\r\n')[1]).toBe(
    '"MD, First University; PhD, Second University","Previously a clinic director","",""',
  );
});

test.each([{ fields: [] }, { fields: ['revenue'] }, { fields: ['emiratesId'] }, { fields: ['name', 'name'] },
  { fields: ['name'], hospitalId: 'hospital-b' }])('rejects invalid export input %j', async (body) => {
  await post(body).expect(400);
  expect(get).not.toHaveBeenCalled();
});

test('requires the Reports permission for a standard admin', async () => {
  get.mockResolvedValueOnce({ data: { data: { ...admin, permissions: ['doctors'] } } });
  await post({ fields: ['specialization'] }).expect(403);
  expect(get).toHaveBeenCalledTimes(1);
});

test('rejects non-hospital admins', async () => {
  await post({ fields: ['availability'] }, 'DOCTOR').expect(403);
  expect(get).not.toHaveBeenCalled();
});

test('returns a header-only CSV for an empty master admin hospital', async () => {
  get.mockResolvedValueOnce({ data: { data: { ...admin, subRole: 'MASTER_ADMIN', permissions: [] } } })
    .mockResolvedValueOnce({ data: { data: [], pagination: { total: 0 } } });
  const response = await post({ fields: ['specialization'] }).expect(200);
  expect(response.text.trim()).toBe('"Specialization"');
});

test('rejects an incomplete upstream dataset without sending a partial file', async () => {
  get.mockResolvedValueOnce({ data: { data: admin } })
    .mockResolvedValueOnce({ data: { data: [doctor], pagination: { total: 2 } } });
  const response = await post({ fields: ['name'] }).expect(502);
  expect(response.headers['content-disposition']).toBeUndefined();
});
