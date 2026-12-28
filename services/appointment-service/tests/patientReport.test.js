const test = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.PATIENT_REPORT_TEST_DATABASE_URL;
process.env.DATABASE_URL = url || 'postgresql://unused:unused@127.0.0.1:1/unused';
const prisma = require('../src/prisma/prisma');
const {getPatientReport} = require('../src/service/patientReport.service');
const range = {from:'2026-02-01',to:'2026-02-01'};
const now = new Date('2026-02-01T10:00:00Z');
test('validates scope, type and calendar before database access',async()=>{
 for(const input of [{...range,from:'2026-02-30'},{...range,to:'2026-01-31'},{...range,to:'2027-02-02'},{...range,consultationType:'INVALID'}]) await assert.rejects(getPatientReport('H1',input));
 await assert.rejects(getPatientReport('',range));
});
test('SQL metrics, history across types, isolation, boundaries and invariants',{skip:!url},async()=>{
 const fixtureDb = new (require('@prisma/client').PrismaClient)();
 try { await fixtureDb.$transaction(async tx=>{
 await tx.$executeRawUnsafe(`CREATE TEMP TABLE slots (id text PRIMARY KEY, "startTime" timestamp NOT NULL)`);
 await tx.$executeRawUnsafe(`CREATE TYPE pg_temp."ConsultationType" AS ENUM ('VIDEO','AUDIO','CHAT')`);
 await tx.$executeRawUnsafe(`CREATE TEMP TABLE appointments ("patientId" text,"hospitalId" text,"slotId" text,status text, notes text,"consultationType" "ConsultationType")`);
 await tx.$executeRawUnsafe(`INSERT INTO slots VALUES ('old','2026-01-01'),('begin','2026-01-31 20:00'),('now','2026-02-01 10:00'),('end','2026-02-01 20:00')`);
 await tx.$executeRawUnsafe(`INSERT INTO appointments VALUES
 ('return','H1','old','COMPLETED',null,'AUDIO'),
 ('return','H1','begin','COMPLETED',null,'VIDEO'),
 ('new','H1','begin','COMPLETED',null,'VIDEO'),
 ('new','H1','now','COMPLETED',null,'VIDEO'),
 ('future','H1','now','CONFIRMED',null,'VIDEO'),
 ('cancel','H1','begin','CANCELLED',null,'VIDEO'),
 ('replaced','H1','begin','CANCELLED','Rescheduled to new slot','VIDEO'),
 ('other','H2','begin','COMPLETED',null,'VIDEO'),
 ('edge','H1','end','COMPLETED',null,'VIDEO')`);
 const original=prisma.$queryRaw; prisma.$queryRaw=(...args)=>tx.$queryRaw(...args);
 try {
 const result=await getPatientReport('H1',{...range,consultationType:'VIDEO'},now);
 assert.equal(result.population.hospitalAssociatedPatients,6);
 assert.deepEqual(result.activity,{uniquePatients:4,uniqueCompletedPatients:2,upcomingPatients:1,firstTimeCompletedPatients:1,returningCompletedPatients:1,repeatCompletedPatients:1,completedAppointments:3,repeatRateDenominator:2,repeatRate:0.5,averageCompletedAppointmentsPerPatient:1.5});
 assert.deepEqual(result.trend,[{date:'2026-02-01',uniquePatients:4,uniqueCompletedPatients:2}]);
 for(const type of [undefined,'VIDEO','AUDIO','CHAT']) {
 const r=await getPatientReport('H1',{...range,consultationType:type},now);const a=r.activity;
 assert.equal(a.firstTimeCompletedPatients+a.returningCompletedPatients,a.uniqueCompletedPatients);
 assert.ok(a.uniqueCompletedPatients<=a.uniquePatients);assert.ok(a.repeatCompletedPatients<=a.uniqueCompletedPatients);
 assert.ok(a.repeatRate===null||(a.repeatRate>=0&&a.repeatRate<=1));
 if(!a.uniqueCompletedPatients){assert.equal(a.repeatRate,null);assert.equal(a.averageCompletedAppointmentsPerPatient,null);}
 }
 const empty=await getPatientReport('EMPTY',range,now);assert.equal(empty.population.hospitalAssociatedPatients,0);
 const weekly=await getPatientReport('H1',{from:'2026-02-01',to:'2026-03-05'},now);assert.equal(weekly.granularity,'week');assert.equal(weekly.trend[0].date,'2026-01-26');
 const monthly=await getPatientReport('H1',{from:'2026-02-01',to:'2026-06-01'},now);assert.equal(monthly.granularity,'month');
 } finally {prisma.$queryRaw=original;}
 },{timeout:30000}); } finally {await fixtureDb.$disconnect(); await prisma.$disconnect();}
});


test('patient internal route requires service authentication and validates body',async()=>{
 const express=require('express'); const routes=require('../src/routes/patientReport.routes');
 const previous=process.env.INTERNAL_SERVICE_SECRET;process.env.INTERNAL_SERVICE_SECRET='fixture-key';
 const server=express().use(express.json()).use(routes).listen(0,'127.0.0.1');
 await new Promise(resolve=>server.once('listening',resolve));
 try {
 const send=(headers={})=>fetch(`http://127.0.0.1:${server.address().port}/summary`,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({hospitalId:'H1',from:'bad',to:'bad',consultationType:'INVALID'})});
 assert.equal((await send()).status,403);
 assert.equal((await send({'x-internal-sig':'fixture-key'})).status,400);
 } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));if(previous===undefined)delete process.env.INTERNAL_SERVICE_SECRET;else process.env.INTERNAL_SERVICE_SECRET=previous;}
});
