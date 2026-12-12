import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PrismaService } from '../database/prisma.module.js';
import {
  AdminSessions,
  FLOW_COOKIE,
  FLOW_MS,
  randomToken,
  SESSION_COOKIE,
  SESSION_MS,
} from './admin-session.js';
import { AdminGuard, type AdminRequest } from './admin.guard.js';
import { GoogleLogin } from './google-login.js';

@Controller('admin')
export class AdminController {
  constructor(
    private readonly sessions: AdminSessions,
    private readonly google: GoogleLogin,
    private readonly db: PrismaService,
  ) {}

  @Get('auth/google')
  start(@Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const state = randomToken();
      const nonce = randomToken();
      const location = this.google.authorizationUrl(state, nonce);
      res.cookie(FLOW_COOKIE, this.sessions.beginLogin({ state, nonce }), {
        ...this.sessions.cookieOptions,
        maxAge: FLOW_MS,
      });
      res.redirect(location);
    } catch {
      res.redirect(
        this.sessions.frontend + '/admin/login?error=sign-in-failed',
      );
    }
  }

  @Get('auth/google/callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const options = this.sessions.cookieOptions;
    res.clearCookie(FLOW_COOKIE, options);
    let destination = '/admin/login?error=sign-in-failed';
    try {
      const flow = this.sessions.loginFlow(req.headers.cookie);
      const { code, state, error } = req.query;
      if (
        flow &&
        !error &&
        state === flow.state &&
        typeof code === 'string' &&
        code
      ) {
        const identity = await this.google.identity(code, flow.nonce);
        if (identity.verified && this.sessions.eligible(identity.email)) {
          res.cookie(SESSION_COOKIE, this.sessions.issue(identity.email), {
            ...options,
            maxAge: SESSION_MS,
          });
          destination = '/admin';
        } else {
          destination = '/admin/login?error=access-denied';
        }
      }
    } catch {
      // Provider failures may contain credentials. Return only the public error code.
    }
    if (destination !== '/admin') res.clearCookie(SESSION_COOKIE, options);
    res.redirect(this.sessions.frontend + destination);
  }

  @Get('session')
  @UseGuards(AdminGuard)
  session(@Req() req: AdminRequest) {
    return { csrfToken: req.adminSession.csrfToken };
  }

  @Get('documents')
  @UseGuards(AdminGuard)
  async documents() {
    const items = await this.db.document.findMany({
      select: { id: true, originalName: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return { items };
  }
}
