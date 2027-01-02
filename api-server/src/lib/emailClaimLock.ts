import type { db } from "@workspace/db";
import { sql } from "drizzle-orm";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Serialize claims for the normalized email across public registration and
// authenticated email changes, without making any historical unverified
// duplicate rows invalid. Hold only during database work, never mail delivery.
export async function lockEmailClaim(tx: Transaction, normalizedEmail: string) {
  await tx.execute(sql`SELECT set_config('lock_timeout', '5000', true)`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["user-email-claim", normalizedEmail])}, 0))`);
}

export function postgresFailure(error: unknown): { code: string; constraint: string } {
  const outer = error as { code?: unknown; constraint?: unknown; cause?: { code?: unknown; constraint?: unknown } } | null;
  return { code: String(outer?.cause?.code || outer?.code || ""), constraint: String(outer?.cause?.constraint || outer?.constraint || "") };
}
