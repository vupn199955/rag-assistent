import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AdminSessions, type Session } from './admin-session.js';

export interface AdminRequest extends Request {
  adminSession: Session;
}

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(private readonly sessions: AdminSessions) {}

  canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    http.getResponse<Response>().setHeader('Cache-Control', 'no-store');
    const req = http.getRequest<AdminRequest>();
    const session = this.sessions.authorize(req.headers.cookie);
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.get('X-CSRF-Token') !== session.csrfToken
    ) {
      throw new ForbiddenException();
    }
    req.adminSession = session;
    return true;
  }
}
