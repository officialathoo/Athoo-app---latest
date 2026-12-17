import { parsePlainText } from "../lib/contentSecurity";
import { boundedWholeAmount } from "./bookingAmounts";
import crypto from "crypto";
import { db } from "@workspace/db";
import { bookingsTable, reviewsTable, usersTable } from "@workspace/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";

export class ReviewSubmissionError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function submitBookingReview(input: {
  bookingId: string;
  customerId: string;
  rating: unknown;
  review?: unknown;
}) {
  const rating = boundedWholeAmount(input.rating, { min: 1, max: 5 });
  const review = parsePlainText(input.review ?? "", { max: 500, multiline: true });
  if (rating === null) {
    throw new ReviewSubmissionError(400, "Rating must be an integer between 1 and 5");
  }
  if (review === null) {
    throw new ReviewSubmissionError(400, "Review must be 500 characters or fewer");
  }

  return db.transaction(async (tx) => {
    const booking = await tx.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, input.bookingId) });
    if (!booking) throw new ReviewSubmissionError(404, "Booking not found");
    if (booking.customerId !== input.customerId) {
      throw new ReviewSubmissionError(403, "Only the booking customer can submit a review");
    }
    if (booking.status !== "completed") {
      throw new ReviewSubmissionError(400, "Only completed bookings can be reviewed");
    }

    const updatedRows = await tx
      .update(bookingsTable)
      .set({ rating, review: review || null, updatedAt: new Date() })
      .where(and(
        eq(bookingsTable.id, input.bookingId),
        eq(bookingsTable.customerId, input.customerId),
        eq(bookingsTable.status, "completed"),
        isNull(bookingsTable.rating),
      ))
      .returning();

    if (updatedRows.length === 0) {
      throw new ReviewSubmissionError(409, "This booking has already been reviewed");
    }
    const updated = updatedRows[0];

    await tx.insert(reviewsTable).values({
      id: crypto.randomUUID(),
      bookingId: updated.id,
      reviewerId: updated.customerId,
      reviewerName: updated.customerName,
      reviewedId: updated.providerId,
      reviewedName: updated.providerName,
      rating,
      review: review || null,
      updatedAt: new Date(),
    }).onConflictDoNothing({ target: reviewsTable.bookingId });

    // Serialize aggregate refreshes for the same provider so concurrent reviews
    // cannot overwrite a newer rating/count with an older snapshot.
    await tx.execute(sql`SELECT id FROM users WHERE id = ${updated.providerId} FOR UPDATE`);

    const [summary] = await tx
      .select({
        average: sql<number>`round(avg(${reviewsTable.rating})::numeric, 0)`,
        count: sql<number>`count(*)::int`,
      })
      .from(reviewsTable)
      .where(and(eq(reviewsTable.reviewedId, updated.providerId), eq(reviewsTable.isDisputed, false)));

    await tx.update(usersTable).set({
      rating: Number(summary?.average || 0),
      ratingCount: Number(summary?.count || 0),
    }).where(eq(usersTable.id, updated.providerId));

    return updated;
  });
}
