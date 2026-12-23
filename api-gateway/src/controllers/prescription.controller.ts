import {
  Controller,
  All,
  Get,
  Req,
  Res,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { HttpProxyService } from '../http-proxy/http-proxy.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Public } from '../common/decorators/public.decorator';

/**
 * Prescription Controller
 * Routes: /api/v1/prescriptions/*
 * Target: medical-records-service /api/prescriptions
 * Access: Authenticated users only
 */
@ApiTags('prescriptions')
@ApiBearerAuth('JWT-auth')
@Controller('prescriptions')
@UseGuards(JwtAuthGuard)
export class PrescriptionController {
  constructor(private readonly httpProxyService: HttpProxyService) {}

  @Public()
  @Get('verify/:rxId')
  async verifyPublic(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.proxyRequest(req, res);
  }

  @All()
  async proxyBase(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.proxyRequest(req, res);
  }

  @All('*')
  async proxyRequest(@Req() req: Request, @Res() res: Response): Promise<void> {
    const correlationId = req.headers['x-correlation-id'] as string;
    const rawUrl = (req as any).originalUrl || req.url || '';
    const incomingPath = rawUrl.split('?')[0];
    const suffix = incomingPath.replace(/^\/api\/v1\/prescriptions/, '') || '';
    const path = `/api/prescriptions${suffix}`;
    const user = (req as any).user;

    const isBinaryPdf = suffix.endsWith('/medical-certificate');

    try {
      const response = await this.httpProxyService.proxyRequest('MEDICAL_RECORDS', {
        method: req.method,
        url: path,
        headers: this.extractHeaders(req),
        body: req.body,
        query: req.query as Record<string, any>,
        correlationId,
        userId: user?.userId,
        role: user?.role,
        tenantId: user?.tenantId,
        ...(isBinaryPdf && { responseType: 'arraybuffer' }),
      });

      if (isBinaryPdf) {
        const contentType = String(response.headers?.['content-type'] || '');
        if (contentType.includes('application/pdf')) {
          res.setHeader('Content-Type', 'application/pdf');
          if (response.headers?.['content-disposition']) {
            res.setHeader('Content-Disposition', response.headers['content-disposition']);
          }
          res.status(response.status).send(Buffer.from(response.data));
          return;
        }
        const text = Buffer.from(response.data).toString('utf8');
        try {
          res.status(response.status).json(JSON.parse(text));
        } catch {
          res.status(response.status).send(text);
        }
        return;
      }

      res.status(response.status).json(response.data);
    } catch (error: any) {
      const status = error.status || HttpStatus.INTERNAL_SERVER_ERROR;
      res.status(status).json({
        error: {
          code: 'PROXY_ERROR',
          message: error.message || 'Internal server error',
          correlationId,
        },
      });
    }
  }

  private extractHeaders(req: Request): Record<string, string> {
    const headers: Record<string, string> = {};
    const allowedHeaders = ['content-type', 'accept', 'x-tenant-id', 'authorization'];

    for (const [key, value] of Object.entries(req.headers)) {
      if (allowedHeaders.includes(key.toLowerCase())) {
        const val = Array.isArray(value) ? value[0] : value;
        if (typeof val === 'string') headers[key] = val;
      }
    }

    return headers;
  }
}
