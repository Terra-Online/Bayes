import type { Session, User } from "better-auth";

// Fixed projection for the session reader's single token lookup. Keep business
// fields (notably roles and progress) out of Better Auth's user object.
type SessionRow = {
  id: string;
  token: string;
  userId: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  name: string;
  email: string;
  email_verified: number;
  image: string | null;
  nickname: string;
  created_at: string;
  updated_at: string;
};

export async function findSessionWithUser(
  db: D1Database,
  token: string,
): Promise<(Session & { user: User & { nickname: string } }) | null> {
  const row = await db
    .prepare(
      `SELECT s.id, s.token, s.userId, s.expiresAt, s.createdAt, s.updatedAt, s.ipAddress, s.userAgent,
              u.name, u.email, u.email_verified, u.image, u.nickname, u.created_at, u.updated_at
       FROM "auth_sessions" s JOIN users u ON u.id = s.userId
       WHERE s.token = ?1 LIMIT 1`,
    )
    .bind(token)
    .first<SessionRow>();
  if (!row) {
    return null;
  }
  return {
    expiresAt: new Date(row.expiresAt),
    token: row.token,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
    userId: row.userId,
    id: row.id,
    user: {
      name: row.name,
      email: row.email,
      emailVerified: row.email_verified === 1,
      image: row.image,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
      nickname: row.nickname,
      id: row.userId,
    },
  };
}
