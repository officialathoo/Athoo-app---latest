import { pool } from "@workspace/db";

const EXPIRY_BATCH_SIZE = 100;

interface ExpiredNegotiation {
  id: string;
  customerId: string;
  providerId: string;
  service: string;
}

export async function claimExpiredNegotiations(): Promise<ExpiredNegotiation[]> {
  const { rows } = await pool.query<ExpiredNegotiation>(
    `WITH expired AS (
       SELECT id
       FROM negotiations
       WHERE status IN ('customer_offer', 'provider_counter') AND expires_at <= (now() AT TIME ZONE 'UTC')
       ORDER BY expires_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT $1
     )
     UPDATE negotiations AS negotiation
     SET status = 'rejected', updated_at = (now() AT TIME ZONE 'UTC')
     FROM expired
     WHERE negotiation.id = expired.id
     RETURNING negotiation.id, negotiation.customer_id AS "customerId",
       negotiation.provider_id AS "providerId", negotiation.service`,
    [EXPIRY_BATCH_SIZE],
  );
  return rows;
}
