import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';

@Injectable()
export class GoogleLogin {
  constructor(private readonly config: ConfigService) {}

  private client() {
    const clientId = this.config.get<string>('GOOGLE_CLIENT_ID');
    const clientSecret = this.config.get<string>('GOOGLE_CLIENT_SECRET');
    const redirectUri = this.config.get<string>('GOOGLE_CALLBACK_URL');
    if (!clientId || !clientSecret || !redirectUri)
      throw new Error('Configure Google sign-in');
    return new OAuth2Client({ clientId, clientSecret, redirectUri });
  }

  authorizationUrl(state: string, nonce: string) {
    return this.client().generateAuthUrl({
      scope: ['openid', 'email'],
      state,
      nonce,
    });
  }

  async identity(code: string, nonce: string) {
    const client = this.client();
    const { tokens } = await client.getToken(code);
    if (!tokens.id_token) throw new Error('Missing ID token');
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: this.config.getOrThrow<string>('GOOGLE_CLIENT_ID'),
    });
    const claims = ticket.getPayload();
    if (
      !claims ||
      !('nonce' in claims) ||
      claims.nonce !== nonce ||
      claims.exp <= Date.now() / 1000
    ) {
      throw new Error('Invalid ID token');
    }
    return {
      email: claims.email?.trim().toLowerCase() ?? '',
      verified: claims.email_verified === true,
    };
  }
}
