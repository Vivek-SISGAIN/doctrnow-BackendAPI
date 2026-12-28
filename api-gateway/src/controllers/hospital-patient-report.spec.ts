import { PATH_METADATA } from '@nestjs/common/constants';
import { HospitalAdminController } from './hospital-admin.controller';
import { ROLES_KEY, UserRole } from '../common/decorators/roles.decorator';
test('patient summary has an explicit admin route and forwards filters with authenticated identity',async()=>{
 const handler=HospitalAdminController.prototype.proxyPatientReport;
 expect(Reflect.getMetadata(PATH_METADATA,handler)).toBe('reports/patients/summary');
 expect(Reflect.getMetadata(ROLES_KEY,handler)).toEqual([UserRole.HOSPITAL_ADMIN]);
 const proxyRequest=jest.fn().mockResolvedValue({status:200,headers:{},data:{success:true}});
 const controller=new HospitalAdminController({proxyRequest} as any);
 const res={status:jest.fn().mockReturnThis(),json:jest.fn()};
 await controller.proxyPatientReport({method:'GET',originalUrl:'/api/v1/hospital/reports/patients/summary',headers:{authorization:'Bearer fixture','x-user-id':'spoof'},query:{from:'2026-02-01',to:'2026-02-28'},user:{userId:'admin',role:UserRole.HOSPITAL_ADMIN}} as any,res as any);
 expect(proxyRequest).toHaveBeenCalledWith('HOSPITAL_ADMIN',expect.objectContaining({url:'/api/reports/patients/summary',userId:'admin',query:{from:'2026-02-01',to:'2026-02-28'}}));
});
