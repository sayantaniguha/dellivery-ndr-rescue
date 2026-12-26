import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Desk logins for the ops console. Users come from OPS_USERS ("name:password,name2:password2").
 * A login sets an HMAC-signed cookie holding the user name and an expiry; nothing is stored server-side.
 */

const COOKIE = "ops_session";
const SESSION_MS = 12 * 60 * 60 * 1000;

export function parseOpsUsers(spec: string | undefined): Map<string, string> {
  const users = new Map<string, string>();
  for (const pair of (spec ?? "").split(",")) {
    const i = pair.indexOf(":");
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const password = pair.slice(i + 1).trim();
    if (/^[a-z0-9._-]{2,32}$/i.test(name) && password) users.set(name, password);
  }
  return users;
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class OpsAuth {
  constructor(
    private readonly users: Map<string, string>,
    private readonly secret: string,
    private readonly secureCookie: boolean,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.users.size > 0;
  }

  /** Returns the user name if the password matches. */
  check(name: string, password: string): string | undefined {
    const expected = this.users.get(name);
    // Compare against something even for an unknown user, so timing doesn't reveal which names exist.
    const ok = safeEqual(password, expected ?? "\u0000unknown-user");
    return ok && expected !== undefined ? name : undefined;
  }

  login(reply: FastifyReply, user: string): void {
    const value = this.sign(`${user}.${this.now() + SESSION_MS}`);
    reply.header("set-cookie", this.cookie(value, SESSION_MS / 1000));
  }

  logout(reply: FastifyReply): void {
    reply.header("set-cookie", this.cookie("", 0));
  }

  /** The logged-in user, or undefined. */
  user(req: FastifyRequest): string | undefined {
    const raw = readCookie(req.headers.cookie, COOKIE);
    if (!raw) return undefined;
    const dot = raw.lastIndexOf(".");
    if (dot < 0) return undefined;
    const body = raw.slice(0, dot);
    if (!safeEqual(this.sign(body), raw)) return undefined;
    const [user, exp] = [body.slice(0, body.lastIndexOf(".")), Number(body.slice(body.lastIndexOf(".") + 1))];
    if (!this.users.has(user) || !(exp > this.now())) return undefined;
    return user;
  }

  private sign(body: string): string {
    const mac = createHmac("sha256", this.secret).update(`ops-session:${body}`).digest("base64url");
    return `${body}.${mac}`;
  }

  private cookie(value: string, maxAgeSec: number): string {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${this.secureCookie ? "; Secure" : ""}`;
  }
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}
