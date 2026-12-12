import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CookieOptions } from 'express';

export const SESSION_COOKIE = 'rag_admin_session';
export const FLOW_COOKIE = 'rag_admin_login';
export const SESSION_MS = 30 * 60_000;
export const FLOW_MS = 5 * 60_000;
export const randomToken = () => randomBytes(32).toString('base64url');

export interface Session {
  email: string;
  csrfToken: string;
}
interface LoginFlow {
  state: string;
  nonce: string;
}

@Injectable()
export class AdminSessions {
  constructor(private readonly config: ConfigService) {}

  get frontend() {
    return new URL(
      this.config.get('FRONTEND_ORIGIN') ?? 'http://localhost:3000',
    ).origin;
  }

  get cookieOptions(): CookieOptions {
    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.frontend.startsWith('https://'),
      path: '/',
    };
  }

  eligible(email: string) {
    const entries = this.config.get<string>('ADMIN_EMAIL_ALLOWLIST') ?? '';
    return (
      !!email &&
      entries.split(',').some((entry) => entry.trim().toLowerCase() === email)
    );
  }

  issue(email: string) {
    return this.seal(
      SESSION_COOKIE,
      { email, csrfToken: randomToken() },
      SESSION_MS,
    );
  }

  authorize(cookies?: string) {
    const session = this.open<Session>(SESSION_COOKIE, cookies);
    if (!session) throw new UnauthorizedException();
    if (!this.eligible(session.email)) throw new ForbiddenException();
    return session;
  }

  beginLogin(flow: LoginFlow) {
    return this.seal(FLOW_COOKIE, flow, FLOW_MS);
  }

  loginFlow(cookies?: string) {
    return this.open<LoginFlow>(FLOW_COOKIE, cookies);
  }

  private mac(name: string, payload: string) {
    const key = this.config.get<string>('ADMIN_SESSION_SECRET');
    if (!key || Buffer.byteLength(key) < 32)
      throw new Error('Configure ADMIN_SESSION_SECRET');
    return createHmac('sha256', key)
      .update(name + '.' + payload)
      .digest('base64url');
  }

  private seal(name: string, claims: Session | LoginFlow, lifetime: number) {
    const payload = Buffer.from(
      JSON.stringify({ ...claims, exp: Date.now() + lifetime }),
    ).toString('base64url');
    return payload + '.' + this.mac(name, payload);
  }

  private open<T>(name: string, header?: string): T | undefined {
    const cookies = header
      ?.split(';')
      .map((c) => c.trim())
      .filter((c) => c.startsWith(name + '='));
    if (cookies?.length !== 1) return;
    const parts = cookies[0].slice(name.length + 1).split('.');
    if (parts.length !== 2) return;
    const [payload, signature] = parts;
    try {
      const expected = Buffer.from(this.mac(name, payload));
      const actual = Buffer.from(signature);
      if (
        expected.length !== actual.length ||
        !timingSafeEqual(expected, actual)
      )
        return;
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (claims.exp > Date.now()) return claims;
    } catch {
      return;
    }
  }
}
