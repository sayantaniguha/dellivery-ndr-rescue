import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { tmsAccounts } from "../db/schema.js";

// TMS keys are stored so a conversation can keep writing back after the request that
// brought the key (the eval hooks send it only once). They are encrypted at rest and
// looked up by a hash, so the plain key never sits in the database or the logs.

export function keyFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

function cipherKey(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

export function encryptKey(apiKey: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(secret), iv);
  const data = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data].map((p) => (typeof p === "string" ? p : p.toString("base64url"))).join(":");
}

export function decryptKey(stored: string, secret: string): string {
  const [version, iv, tag, data] = stored.split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Unrecognised encrypted key format");
  const decipher = createDecipheriv("aes-256-gcm", cipherKey(secret), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

/** The account row for this key, created on first use. Returns its id. */
export async function ensureAccount(db: Db, apiKey: string, secret: string, label?: string): Promise<number> {
  const fingerprint = keyFingerprint(apiKey);
  const [created] = await db
    .insert(tmsAccounts)
    .values({ fingerprint, encryptedKey: encryptKey(apiKey, secret), label })
    .onConflictDoNothing({ target: tmsAccounts.fingerprint })
    .returning({ id: tmsAccounts.id });
  if (created) return created.id;
  const [existing] = await db.select({ id: tmsAccounts.id }).from(tmsAccounts).where(eq(tmsAccounts.fingerprint, fingerprint));
  return existing!.id;
}

export async function accountKey(db: Db, accountId: number, secret: string): Promise<string> {
  const [row] = await db.select({ encryptedKey: tmsAccounts.encryptedKey }).from(tmsAccounts).where(eq(tmsAccounts.id, accountId));
  if (!row) throw new Error(`No TMS account ${accountId}`);
  return decryptKey(row.encryptedKey, secret);
}
