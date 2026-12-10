import type { z } from "zod";

import { ApiError } from "@/lib/errors";
import type { nativeAppleExchangeSchema } from "@/routes/schema/auth";
import { createUser } from "@/services/auth/createUser";

type FullName = z.output<typeof nativeAppleExchangeSchema>["fullName"];
type EmailOwner = { id: string; email_verified: number };

function findLinkedUser(db: D1Database, subject: string) {
  return db
    .prepare(
      "SELECT userId FROM auth_accounts WHERE providerId = 'apple' AND accountId = ?1 LIMIT 1",
    )
    .bind(subject)
    .first<{ userId: string }>();
}

function findEmailOwner(db: D1Database, email: string) {
  return db
    .prepare("SELECT id, email_verified FROM users WHERE LOWER(email) = ?1 LIMIT 1")
    .bind(email)
    .first<EmailOwner>();
}

function requireVerified(owner: EmailOwner) {
  if (owner.email_verified !== 1) {
    throw new ApiError(
      409,
      "ACCOUNT_NOT_LINKED",
      "Verify the existing account before linking Apple.",
    );
  }
}

function providerConflict(): ApiError {
  return new ApiError(409, "PROVIDER_CONFLICT", "This account already has a different Apple link.");
}

async function linkVerifiedUser(db: D1Database, owner: EmailOwner, subject: string, email: string) {
  requireVerified(owner);
  const linked = await db
    .prepare(`INSERT INTO auth_accounts (id, accountId, providerId, userId, createdAt, updatedAt)
    SELECT ?1, ?2, 'apple', id, ?3, ?3 FROM users
    WHERE id = ?4 AND email_verified = 1 AND LOWER(email) = ?5
      AND NOT EXISTS (SELECT 1 FROM auth_accounts a WHERE a.userId = users.id AND a.providerId = 'apple')
    ON CONFLICT(providerId, accountId) DO NOTHING RETURNING userId`)
    .bind(crypto.randomUUID(), subject, new Date().toISOString(), owner.id, email)
    .first<{ userId: string }>();
  if (linked) {
    return linked.userId;
  }

  const [subjectOwner, currentOwner] = await Promise.all([
    findLinkedUser(db, subject),
    findEmailOwner(db, email),
  ]);
  if (currentOwner) {
    requireVerified(currentOwner);
  }
  if (subjectOwner?.userId === owner.id && currentOwner?.id === owner.id) {
    return owner.id;
  }
  throw providerConflict();
}

export async function resolveAppleAccount(
  db: D1Database,
  identity: { subject: string; email?: string },
  fullName: FullName,
): Promise<string> {
  const { subject, email } = identity;
  const linked = await findLinkedUser(db, subject);
  if (linked) {
    return linked.userId;
  }
  if (!email) {
    throw new ApiError(403, "ACCESS_DENIED", "Apple must provide a verified email.");
  }

  const owner = await findEmailOwner(db, email);
  if (owner) {
    return linkVerifiedUser(db, owner, subject, email);
  }
  const id = crypto.randomUUID();
  const name = (
    fullName?.nickname?.trim() ||
    [fullName?.givenName?.trim(), fullName?.familyName?.trim()].filter(Boolean).join(" ") ||
    email.split("@")[0]!
  ).slice(0, 64);
  const now = new Date();
  try {
    await createUser(db, {
      id,
      email,
      name,
      emailVerified: true,
      image: null,
      createdAt: now,
      updatedAt: now,
      appleSubject: subject,
    });
    return id;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !/UNIQUE constraint failed: (?:users\.email|auth_accounts\.providerId, auth_accounts\.accountId)\b/.test(
        error.message,
      )
    ) {
      throw error;
    }
    const [subjectOwner, currentOwner] = await Promise.all([
      findLinkedUser(db, subject),
      findEmailOwner(db, email),
    ]);
    if (currentOwner) {
      return linkVerifiedUser(db, currentOwner, subject, email);
    }
    if (subjectOwner) {
      throw providerConflict();
    }
    throw error;
  }
}
