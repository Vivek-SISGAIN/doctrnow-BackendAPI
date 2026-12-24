import { Controller, Get } from '@nestjs/common';
import * as path from 'path';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import {
  HealthCheckService,
  HealthCheck,
  MemoryHealthIndicator,
  DiskHealthIndicator,
} from '@nestjs/terminus';
import { ConfigService } from '@nestjs/config';
import { Public } from './common/decorators/public.decorator';
import { RedisHealthIndicator } from './common/health/redis.health';

@ApiTags('health')
@Controller()
export class AppController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly memory: MemoryHealthIndicator,
    private readonly disk: DiskHealthIndicator,
    private readonly redis: RedisHealthIndicator,
    private readonly configService: ConfigService,
  ) {}

  @Public()
  @Get('health')
  @HealthCheck()
  @ApiOperation({ summary: 'Health check endpoint with system checks' })
  @ApiResponse({
    status: 200,
    description: 'Gateway is healthy',
  })
  @ApiResponse({
    status: 503,
    description: 'Gateway is unhealthy',
  })
  check() {
    const diskPath =
      process.platform === 'win32' ? path.parse(process.cwd()).root : '/';
    const checks: Array<() => Promise<any>> = [
      () => this.memory.checkHeap('memory_heap', 150 * 1024 * 1024), // 150MB
      () => this.memory.checkRSS('memory_rss', 300 * 1024 * 1024), // 300MB
      () =>
        this.disk.checkStorage('storage', {
          path: diskPath,
          thresholdPercent: 0.9, // Alert if disk usage > 90%
        }),
    ];
    const redisOptionalRaw = this.configService.get<string | boolean>('REDIS_OPTIONAL', false);
    const redisOptional = redisOptionalRaw === true || redisOptionalRaw === 'true';
    if (!redisOptional) {
      checks.push(() => this.redis.isHealthy('redis'));
    }
    return this.health.check(checks);
  }

  @Public()
  @Get('health/liveness')
  @ApiOperation({ summary: 'Liveness probe (simple check)' })
  @ApiResponse({
    status: 200,
    description: 'Service is alive',
  })
  liveness(): { status: string; service: string; timestamp: string } {
    return {
      status: 'alive',
      service: 'api-gateway',
      timestamp: new Date().toISOString(),
    };
  }
}

