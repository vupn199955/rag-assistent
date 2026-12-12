import { ConfigService } from '@nestjs/config';
import type { ExecutionContext } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  LoginTicket,
  OAuth2Client,
  type TokenPayload,
  type VerifyIdTokenOptions,
} from 'google-auth-library';
import type { PrismaService } from '../database/prisma.module.js';
import { AdminController } from './admin.controller.js';
import { AdminGuard } from './admin.guard.js';
import {
  AdminSessions,
  FLOW_COOKIE,
  FLOW_MS,
  SESSION_COOKIE,
  SESSION_MS,
} from './admin-session.js';
import { GoogleLogin } from './google-login.js';

// Select the promise overloads used by the application.
const googleClient: {
  getToken(code: string): Promise<unknown>;
  verifyIdToken(options: VerifyIdTokenOptions): Promise<LoginTicket>;
} = OAuth2Client.prototype;

const config = new ConfigService({
  FRONTEND_ORIGIN: 'https://portal.example',
  GOOGLE_CALLBACK_URL: 'https://portal.example/api/admin/auth/google/callback',
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  ADMIN_SESSION_SECRET: 'test-only'.repeat(5),
  ADMIN_EMAIL_ALLOWLIST: ' Admin@Example.org ,',
});
const sessions = new AdminSessions(config);
const db = { document: { findMany: vi.fn() } };
const admin = new AdminController(
  sessions,
  new GoogleLogin(config),
  db as unknown as PrismaService,
);

function response() {
  const mock = {
    setHeader: vi.fn(),
    cookie: vi.fn(),
    clearCookie: vi.fn(),
    redirect: vi.fn(),
  };
  return { mock, res: mock as unknown as Response };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Google authorization code callback', () => {
  it.each([
    'eligible',
    'unverified',
    'unlisted',
    'wrong state',
    'wrong nonce',
    'expired flow',
    'expired token',
    'verification failed',
  ])('%s', async (scenario) => {
    const start = response();
    admin.start(start.res);
    const url = new URL(start.mock.redirect.mock.calls[0][0]);
    expect(url.searchParams.get('client_id')).toBe('test-client');
    expect(url.searchParams.get('redirect_uri')).toBe(
      config.get('GOOGLE_CALLBACK_URL'),
    );
    const nonce = url.searchParams.get('nonce');
    expect(nonce).toBeTruthy();
    const exchange = vi
      .spyOn(googleClient, 'getToken')
      .mockResolvedValue({ tokens: { id_token: 'provider-token' }, res: null });
    const payload = {
      email:
        scenario === 'unlisted'
          ? 'admin@example.org.evil'
          : ' ADMIN@example.org ',
      email_verified: scenario !== 'unverified',
      nonce: scenario === 'wrong nonce' ? 'other' : nonce,
      exp:
        Math.floor(Date.now() / 1000) +
        (scenario === 'expired token' ? -1 : 3600),
    };
    const verify = vi
      .spyOn(googleClient, 'verifyIdToken')
      .mockResolvedValue(new LoginTicket('', payload as TokenPayload));
    if (scenario === 'verification failed')
      verify.mockRejectedValue(new Error('Invalid signature'));
    if (scenario === 'expired flow') vi.setSystemTime(Date.now() + FLOW_MS + 1);
    const state =
      scenario === 'wrong state' ? 'wrong' : url.searchParams.get('state');
    const req = {
      headers: {
        cookie: FLOW_COOKIE + '=' + start.mock.cookie.mock.calls[0][1],
      },
      query: { state, code: 'auth-code' },
    };
    const callback = response();
    await admin.callback(req as unknown as Request, callback.res);
    if (scenario === 'wrong state' || scenario === 'expired flow')
      expect(exchange).not.toHaveBeenCalled();
    else
      expect(verify).toHaveBeenCalledWith({
        idToken: 'provider-token',
        audience: 'test-client',
      });
    if (scenario === 'eligible') {
      expect(callback.mock.redirect).toHaveBeenCalledWith(
        'https://portal.example/admin',
      );
      expect(callback.mock.cookie).toHaveBeenCalledWith(
        SESSION_COOKIE,
        expect.any(String),
        {
          httpOnly: true,
          sameSite: 'lax',
          secure: true,
          path: '/',
          maxAge: SESSION_MS,
        },
      );
      expect(
        sessions.authorize(
          SESSION_COOKIE + '=' + callback.mock.cookie.mock.calls[0][1],
        ).email,
      ).toBe('admin@example.org');
    } else {
      const error = ['unverified', 'unlisted'].includes(scenario)
        ? 'access-denied'
        : 'sign-in-failed';
      expect(callback.mock.redirect).toHaveBeenCalledWith(
        'https://portal.example/admin/login?error=' + error,
      );
      expect(callback.mock.cookie).not.toHaveBeenCalled();
    }
  });
});

describe('admin guard', () => {
  it('checks expiration, integrity, current membership and per-session CSRF', () => {
    const cookie = SESSION_COOKIE + '=' + sessions.issue('admin@example.org');
    const csrf = sessions.authorize(cookie).csrfToken;
    const guard = new AdminGuard(sessions);
    function check(header?: string, token?: string, method = 'GET') {
      const req = { headers: { cookie: header }, method, get: () => token };
      return guard.canActivate({
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => response().res,
        }),
      } as unknown as ExecutionContext);
    }
    expect(() => check()).toThrow('Unauthorized');
    expect(() => check(cookie + 'x')).toThrow('Unauthorized');
    expect(check(cookie)).toBe(true);
    expect(check(cookie, csrf, 'POST')).toBe(true);
    expect(() => check(cookie, undefined, 'POST')).toThrow('Forbidden');
    const other = SESSION_COOKIE + '=' + sessions.issue('admin@example.org');
    expect(() => check(other, csrf, 'POST')).toThrow('Forbidden');
    const revoked =
      SESSION_COOKIE + '=' + sessions.issue('removed@example.org');
    expect(() => check(revoked)).toThrow('Forbidden');
    vi.setSystemTime(Date.now() + SESSION_MS + 1);
    expect(() => check(cookie)).toThrow('Unauthorized');
  });
});

it('reads historical documents directly from Prisma in stable order and returns empty results', async () => {
  const old = {
    id: 'stored-id',
    originalName: 'Original Name.pdf',
    createdAt: new Date('2019-02-03T04:05:06Z'),
  };
  db.document.findMany.mockResolvedValueOnce([old]).mockResolvedValueOnce([]);
  expect(JSON.parse(JSON.stringify(await admin.documents()))).toEqual({
    items: [{ ...old, createdAt: '2019-02-03T04:05:06.000Z' }],
  });
  expect(db.document.findMany).toHaveBeenCalledWith({
    select: { id: true, originalName: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  await expect(admin.documents()).resolves.toEqual({ items: [] });
});
