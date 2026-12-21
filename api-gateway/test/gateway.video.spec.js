const { Test } = require('@nestjs/testing');
const { ConfigService } = require('@nestjs/config');
const request = require('supertest');
const { AgoraController } = require('../src/controllers/agora.controller');
const { JwtAuthGuard } = require('../src/auth/guards/jwt-auth.guard');

let app;
const credentials = { AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32) };
const config = { get: jest.fn() };

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    controllers: [AgoraController],
    providers: [{ provide: ConfigService, useValue: config }],
  }).overrideGuard(JwtAuthGuard).useValue({
    canActivate: ctx => ctx.switchToHttp().getRequest().headers.authorization === 'Bearer test',
  }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  await app.init();
});
afterAll(async () => app?.close());
beforeEach(() => config.get.mockImplementation(key => credentials[key]));

const get = () => request(app.getHttpServer()).get('/api/v1/agora/token');
const token = query => get().set('Authorization', 'Bearer test').query(query);

test('the token route passes through the authentication guard', async () => {
  await get().query({ channel: 'appointment-a' }).expect(403);
  expect(config.get).not.toHaveBeenCalled();
});

test('join and renewal return one-hour RTC tokens for the same channel', async () => {
  const earliest = Math.floor(Date.now() / 1000) + 3600;
  for (const uid of [0, 42]) {
    const { body } = await token({ channel: ' appointment-a ', ...(uid && { uid }) }).expect(200);
    expect(body).toEqual({
      appId: credentials.AGORA_APP_ID, channel: 'appointment-a', uid,
      token: expect.stringMatching(/^006.+/), expiresAt: expect.any(Number),
    });
    expect(body.expiresAt).toBeGreaterThanOrEqual(earliest);
    expect(body.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
  }
});

test.each(Object.keys(credentials))('missing %s returns no token', async missing => {
  config.get.mockImplementation(key => key === missing ? undefined : credentials[key]);
  const { body } = await token({ channel: 'appointment-a' }).expect(400);
  expect(body.token).toBeUndefined();
});

test.each([{}, { channel: ' ' }, { channel: 'x'.repeat(65) },
  ...['invalid', '-1', '4294967296'].map(uid => ({ channel: 'appointment-a', uid })),
])('rejects invalid query %j', async query => {
  await token(query).expect(400);
});
