import { createHash, timingSafeEqual } from 'node:crypto';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

export type AdminTokenPayload = { sub: string; role: 'admin' };

@Injectable()
export class AuthService {
  private readonly expectedUser: string;
  private readonly expectedPassword: string;

  constructor(
    config: ConfigService,
    private readonly jwt: JwtService,
  ) {
    this.expectedUser = config.getOrThrow<string>('ADMIN_USERNAME');
    // Plain-text password from the environment (ADMIN_PASSWORD)
    this.expectedPassword = config.getOrThrow<string>('ADMIN_PASSWORD');
    if (!this.expectedPassword) throw new Error('ADMIN_PASSWORD must not be empty');
  }

  async login(username: string, password: string) {
    // Check both so timing doesn't reveal whether the username matched
    const userOk = safeEqual(username, this.expectedUser);
    const passwordOk = safeEqual(password, this.expectedPassword);
    if (!userOk || !passwordOk) {
      throw new UnauthorizedException('نام کاربری یا رمز عبور اشتباه است');
    }

    const payload: AdminTokenPayload = { sub: this.expectedUser, role: 'admin' };
    return { accessToken: await this.jwt.signAsync(payload) };
  }
}

// Constant-time comparison; hashing first hides length differences too
function safeEqual(a: string, b: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}
