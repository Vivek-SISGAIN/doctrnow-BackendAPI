import axios from 'axios';
import express from 'express';
import request from 'supertest';
import routes from '../../src/routes/patientReport.routes';
jest.mock('axios');
const get=jest.mocked(axios.get), post=jest.mocked(axios.post);
const app=express().use('/reports',routes);
const read=()=>request(app).get('/reports/summary?from=2026-02-01&to=2026-02-28&consultationType=VIDEO').set('authorization','Bearer fixture').set('x-user-id','admin').set('x-user-role','HOSPITAL_ADMIN');
beforeEach(()=>{jest.resetAllMocks();process.env.APPOINTMENT_SERVICE_URL='http://appointment.test';process.env.INTERNAL_SERVICE_SECRET='fixture';get.mockResolvedValue({data:{data:{userId:'admin',hospitalId:'H1',subRole:'MASTER_ADMIN'}}});post.mockResolvedValue({data:{data:{population:{hospitalAssociatedPatients:2}}}});});
test('resolves hospital through existing authorization and calls only appointment reporting',async()=>{
 const response=await read().expect(200);expect(response.headers['cache-control']).toBe('no-store');
 expect(post).toHaveBeenCalledTimes(1);expect(post).toHaveBeenCalledWith('http://appointment.test/internal/patient-reports/summary',{hospitalId:'H1',from:'2026-02-01',to:'2026-02-28',consultationType:'VIDEO'},expect.any(Object));
});
test('rejects unauthorized caller and arbitrary hospital input',async()=>{
 await request(app).get('/reports/summary').expect(403);
 await read().query({hospitalId:'H2'}).expect(400);expect(post).not.toHaveBeenCalled();
 get.mockResolvedValue({data:{data:{userId:'admin',hospitalId:'H1',subRole:'ADMIN',permissions:[]}}});await read().expect(403);
});
test('maps service failures without exposing downstream data',async()=>{post.mockRejectedValue(new Error('private'));const r=await read().expect(502);expect(r.body.message).not.toContain('private');});

test('forwards typed calendar errors as validation errors',async()=>{
 jest.mocked(axios.isAxiosError).mockReturnValue(true);
 post.mockRejectedValue({response:{status:400,data:{code:'INVALID_PATIENT_REPORT_RANGE',message:'Invalid calendar date'}}});
 const result=await read().expect(400);expect(result.body.message).toBe('Invalid calendar date');
});
