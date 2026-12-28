import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Body,
  Headers,
  Req,
  Res,
  UseGuards,
  UnauthorizedException,
  UnprocessableEntityException,
  BadRequestException,
  ForbiddenException,
  BadGatewayException,
  HttpStatus,
  HttpCode,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuditLog } from '../models/AuditLog';
import {
  AUDIT_EXPORT_LIMIT,
  auditExportFilename,
  buildAuditCsv,
  resolveAuditExportColumns,
} from '../services/auditExport';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles, UserRole } from '../common/decorators/roles.decorator';
import { publishBusinessAuditEvent } from '../services/auditPublisher';
import { SkipThrottle } from '@nestjs/throttler';
import * as jwt from 'jsonwebtoken';
import { HttpProxyService } from '../http-proxy/http-proxy.service';
import { findRecentActivity, MODULES } from '../services/recentActivity';

interface AuditLogFilters {
  hospitalId?: string;
  entityType?: string;
  actionType?: string;
  actionPerformed?: string;
  userId?: string;
  performedByUserId?: string;
  path?: string;
  method?: string;
  statusCode?: number | string;
  startDate?: string;
  endDate?: string;
  search?: string;
}

/** Search text is matched literally, not as a regular expression. */
function escapeRegex(text: string): string {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toIsoDate(value: string, name: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`${name} must be a valid date`);
  }
  return date.toISOString();
}

@ApiTags('audit')
@Controller('audit')
@SkipThrottle()
export class AuditController {
  constructor(private readonly httpProxyService: HttpProxyService) {}

  @Get('recent-activity')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.HOSPITAL_ADMIN)
  @ApiOperation({ summary: "Newest appointment and doctor activity for the admin's hospital" })
  async getRecentActivity(@Req() req: any, @Query('limit') rawLimit?: string) {
    const limit = rawLimit === undefined ? 6 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
      throw new BadRequestException('limit must be a whole number from 1 to 10');
    }
    const userId = req.user?.userId;
    if (!userId) throw new ForbiddenException('Not authorized to view activity.');

    // Hospital and permissions come from the admin's record, never from client headers.
    let response: any;
    try {
      response = await this.httpProxyService.proxyRequest('PROFILE', {
        method: 'GET',
        url: `/api/hospital-admins/${encodeURIComponent(userId)}`,
        correlationId: (req.headers['x-correlation-id'] as string) || `req-${Date.now()}`,
        userId,
        role: req.user.role,
        timeout: 5000,
      });
    } catch {
      throw new BadGatewayException('Could not verify permissions.');
    }
    const admin = response.data?.data;
    if (response.status !== 200 || admin?.userId !== userId || !admin.hospitalId) {
      throw new ForbiddenException('Not authorized to view activity.');
    }

    // Same rule as the portal's usePermissions().
    const modules = MODULES.filter(
      (m) => admin.subRole === 'MASTER_ADMIN' || admin.permissions?.includes(m),
    );
    return { items: await findRecentActivity(admin.hospitalId, modules, limit) };
  }

  @Get('logs')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.SUPER_ADMIN, UserRole.HOSPITAL_ADMIN)
  @ApiOperation({ summary: 'Get paginated audit logs with scoping and filters' })
  async getAuditLogs(
    @Req() req: any,
    @Query('hospitalId') hospitalId?: string,
    @Query('entityType') entityType?: string,
    @Query('actionType') actionType?: string,
    @Query('actionPerformed') actionPerformed?: string,
    @Query('userId') userId?: string,
    @Query('performedByUserId') performedByUserId?: string,
    @Query('path') path?: string,
    @Query('method') method?: string,
    @Query('statusCode') statusCode?: number,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('search') search?: string,
    @Query('page') page: string = '1',
    @Query('limit') limit: string = '10',
  ) {
    const query = this.buildAuditLogQuery(req, {
      hospitalId, entityType, actionType, actionPerformed, userId, performedByUserId,
      path, method, statusCode, startDate, endDate, search,
    });

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const [logs, total] = await Promise.all([
      AuditLog.find(query)
        .sort({ timestamp: -1 })
        .skip(skip)
        .limit(limitNum)
        .exec(),
      AuditLog.countDocuments(query).exec(),
    ]);

    return {
      data: logs,
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    };
  }

  @Get('logs/:eventId')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.SUPER_ADMIN, UserRole.HOSPITAL_ADMIN)
  @ApiOperation({ summary: 'Get a single audit log entry by eventId' })
  async getAuditLogById(@Param('eventId') eventId: string) {
    const log = await AuditLog.findOne({ eventId }).exec();
    if (!log) {
      return { message: 'Audit log not found' };
    }
    return log;
  }

  /**
   * CSV export of audit logs. scope "loaded" exports the given event ids (the rows on the
   * portal's current page); scope "all" exports every row matching the list filters.
   * Both use the same hospital scoping as GET /logs.
   */
  @Post('logs/export')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Roles(UserRole.SUPER_ADMIN, UserRole.HOSPITAL_ADMIN)
  @ApiOperation({ summary: 'Export audit logs as CSV for the loaded rows or all matching rows' })
  async exportAuditLogs(@Req() req: any, @Res() res: Response, @Body() body: any) {
    const scope = body?.scope;
    let query: any;

    if (scope === 'loaded') {
      const ids = body.eventIds;
      if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > 100 ||
        !ids.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 64)
      ) {
        throw new BadRequestException('eventIds must list 1 to 100 audit event ids');
      }
      query = { ...this.buildAuditLogQuery(req, {}), eventId: { $in: ids } };
    } else if (scope === 'all') {
      query = this.buildAuditLogQuery(req, body.filters ?? {});
    } else {
      throw new BadRequestException("scope must be 'loaded' or 'all'");
    }

    const columns = resolveAuditExportColumns(body.fields);
    const logs = await AuditLog.find(query)
      .sort({ timestamp: -1 })
      .limit(AUDIT_EXPORT_LIMIT + 1)
      .lean()
      .exec();
    if (logs.length > AUDIT_EXPORT_LIMIT) {
      throw new UnprocessableEntityException(
        `More than ${AUDIT_EXPORT_LIMIT.toLocaleString('en-US')} audit events match. Narrow your filters and try again.`,
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${auditExportFilename()}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).send(buildAuditCsv(logs, columns));
  }

  /** Scope and filters shared by the audit list and export. Requester scope never comes from the body. */
  private buildAuditLogQuery(req: any, filters: AuditLogFilters): any {
    const {
      hospitalId, entityType, actionType, actionPerformed, userId, performedByUserId,
      path, method, statusCode, startDate, endDate, search,
    } = filters;
    const query: any = {
      action: { $nin: ['HTTP_REQUEST', 'HTTP_RESPONSE'] },
    };

    let requesterRole = req.user?.role || req.headers['x-user-role'];
    let requesterHospitalId = req.user?.hospitalId || req.user?.tenantId || req.headers['x-hospital-id'] || req.headers['x-tenant-id'];

    if ((!requesterRole || !requesterHospitalId) && req.headers?.authorization) {
      try {
        const token = req.headers.authorization.replace(/^Bearer\s+/i, '');
        const decoded: any = jwt.decode(token);
        if (decoded) {
          requesterRole = requesterRole || decoded.role;
          requesterHospitalId = requesterHospitalId || decoded.hospitalId || decoded.tenantId;
        }
      } catch {}
    }

    if (requesterRole === UserRole.HOSPITAL_ADMIN || requesterRole === 'HOSPITAL_ADMIN') {
      query.hospitalId = requesterHospitalId || '__NONE__';
      if (entityType && ['DOCTOR', 'PATIENT', 'APPOINTMENT'].includes(entityType.toUpperCase())) {
        query.entityType = entityType.toUpperCase();
      } else {
        query.entityType = { $in: ['DOCTOR', 'PATIENT', 'APPOINTMENT'] };
      }
    } else {
      if (hospitalId) {
        query.hospitalId = hospitalId;
      }
      if (entityType && entityType !== 'ALL') {
        query.entityType = entityType.toUpperCase();
      }
    }

    if (actionType) {
      query.actionType = actionType;
    }

    if (actionPerformed) {
      query.actionPerformed = new RegExp(escapeRegex(actionPerformed), 'i');
    }

    const effectiveUserId = performedByUserId || userId;
    if (effectiveUserId) {
      query.$or = [
        { userId: effectiveUserId },
        { performedByUserId: effectiveUserId },
      ];
    }

    if (path) {
      query.path = new RegExp(escapeRegex(path), 'i');
    }

    if (method) {
      query.method = method.toUpperCase();
    }

    if (statusCode) {
      query.statusCode = Number(statusCode);
    }

    if (startDate || endDate) {
      query.timestamp = {};
      if (startDate) query.timestamp.$gte = toIsoDate(startDate, 'startDate');
      if (endDate) query.timestamp.$lte = toIsoDate(endDate, 'endDate');
    }

    if (search) {
      const searchRegex = new RegExp(escapeRegex(search), 'i');
      query.$or = [
        ...(query.$or || []),
        { actionPerformed: searchRegex },
        { performedByRole: searchRegex },
        { remarks: searchRegex },
        { path: searchRegex },
        { action: searchRegex },
        { 'metadata.doctorName': searchRegex },
        { 'metadata.patientName': searchRegex },
        { 'metadata.email': searchRegex },
        { 'metadata.doctorId': searchRegex },
        { 'metadata.patientId': searchRegex },
        { 'metadata.appointmentId': searchRegex },
        { entityType: searchRegex },
      ];
    }

    return query;
  }

  @Post('events/internal')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Internal ingestion endpoint for business audit events' })
  async ingestInternalAuditEvent(
    @Body() payload: any,
    @Headers('x-internal-service-key') internalKey?: string,
    @Headers('x-internal-secret') internalSecret?: string,
  ) {
    const expectedSecret =
      process.env.INTERNAL_SERVICE_SECRET || 'super_secret_internal_key_123';
    const providedSecret = internalKey || internalSecret;

    if (!providedSecret || providedSecret !== expectedSecret) {
      throw new UnauthorizedException('Invalid internal service secret');
    }

    if (!payload || !payload.actionPerformed || !payload.timestamp) {
      throw new BadRequestException('actionPerformed and timestamp are required in audit event');
    }

    const savedDoc = await publishBusinessAuditEvent(payload);

    return {
      success: true,
      data: savedDoc,
      message: 'Audit event published successfully',
    };
  }
}
