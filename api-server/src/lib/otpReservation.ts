import { db } from "@workspace/db";
import { otpsTable } from "@workspace/db/schema";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppAccountRole, OtpPurpose } from "./authOtpPolicy";

interface OtpReservation {
  id: string;
  phone: string;
  purpose: OtpPurpose;
  role: AppAccountRole;
  codeHash: string;
  ttlSeconds: number;
  cooldownSeconds: number;
  maxAttempts: number;
}

type ReservationResult =
  | { ok: true; id: string; expiresAt: Date }
  | { ok: false; retryAfterSeconds: number; existingId: string | null };

export async function reserveAuthenticationOtp(args: OtpReservation): Promise<ReservationResult> {
  return db.transaction(async (tx) => {
    // Issuing a code replaces every open code for this phone and purpose.
    const lockKey = `auth-otp:${args.purpose}:${args.phone}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

    const scope = and(eq(otpsTable.phone, args.phone), eq(otpsTable.purpose, args.purpose));
    const previous = await tx.query.otpsTable.findFirst({
      where: and(scope, eq(otpsTable.used, false)),
      columns: { id: true, role: true, createdAt: true },
      orderBy: [desc(otpsTable.createdAt), desc(otpsTable.id)],
    });
    const now = Date.now();
    if (previous?.createdAt) {
      const remainingMs = previous.createdAt.getTime() + args.cooldownSeconds * 1000 - now;
      if (remainingMs > 0) return { ok: false, retryAfterSeconds: Math.ceil(remainingMs / 1000), existingId: previous.role === args.role ? previous.id : null };
    }

    await tx.update(otpsTable)
      .set({ used: true, invalidatedReason: "replaced_by_new_code" })
      .where(and(scope, eq(otpsTable.used, false)));

    const expiresAt = new Date(now + args.ttlSeconds * 1000);
    const [persisted] = await tx.insert(otpsTable).values({
      id: args.id,
      phone: args.phone,
      code: args.codeHash,
      purpose: args.purpose,
      role: args.role,
      attempts: 0,
      maxAttempts: args.maxAttempts,
      expiresAt,
      createdAt: new Date(now),
      used: false,
    }).returning({ id: otpsTable.id, expiresAt: otpsTable.expiresAt });
    if (!persisted || persisted.id !== args.id) throw new Error("OTP persistence verification failed");
    return { ok: true, ...persisted };
  });
}
