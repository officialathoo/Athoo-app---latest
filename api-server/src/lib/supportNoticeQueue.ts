import { db } from "@workspace/db";
import { supportTicketsTable, ticketNotesTable } from "@workspace/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { registerJobHandler } from "./queue";
import { notifyUser } from "./notifications";
import { isSupportPriority, isSupportStatus } from "./supportValidation";
import type { FinanceTx } from "./financeLedger";

const NOTICE_JOB = "support.ticket-notice";
type Notice = { id: string; ticketId: string; kind: "status" | "priority" | "reply"; status?: string; priority?: string; noteId?: string };

// Queue payload contains only event identifiers and enumerated state, never
// ticket text, internal notes, recipient details or media paths.
export async function queueSupportNotice(tx: FinanceTx, notice: Notice) {
  await tx.execute(sql`
    INSERT INTO background_jobs (id, name, payload, max_attempts, available_at, dedupe_key)
    VALUES (${notice.id}, ${NOTICE_JOB}, ${JSON.stringify(notice)}::jsonb, 5, now(), ${"support-notice:" + notice.id})
    ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
  `);
}

export async function deliverSupportNotice(notice: Notice) {
  if (!notice || typeof notice.id !== "string" || typeof notice.ticketId !== "string") throw new Error("Invalid support notice");
  const ticket = await db.query.supportTicketsTable.findFirst({
    where: eq(supportTicketsTable.id, notice.ticketId),
    columns: { id: true, subject: true, userId: true },
  });
  if (!ticket) return;
  if (notice.kind === "reply") {
    if (typeof notice.noteId !== "string") throw new Error("Invalid support reply event");
    const reply = await db.query.ticketNotesTable.findFirst({
      where: and(eq(ticketNotesTable.id, notice.noteId), eq(ticketNotesTable.ticketId, ticket.id), eq(ticketNotesTable.isInternal, false)),
      columns: { id: true },
    });
    if (!reply) return; // internal/deleted notes never notify customers
  } else if ((notice.kind !== "status" && notice.kind !== "priority") || !isSupportStatus(notice.status) || !isSupportPriority(notice.priority)) {
    throw new Error("Invalid support change event");
  }
  const title = notice.kind === "reply" ? "Support Team Replied" : notice.kind === "status" ? "Support Ticket Updated" : "Support Ticket Priority Updated";
  const body = notice.kind === "reply" ? `New reply on your support request: "${ticket.subject}"`
    : notice.kind === "status" ? `Your support request "${ticket.subject}" is now ${notice.status!.replace(/_/g, " ")}.`
    : `Priority for your support request "${ticket.subject}" was updated.`;
  const result = await notifyUser({ id: notice.id, userId: ticket.userId, title, body, type: "system", data: {
    ticketId: ticket.id, link: "/support",
    ...(notice.kind !== "reply" ? { status: notice.status, priority: notice.priority } : {}),
  } });
  if (!result.created) throw new Error("Support inbox persistence failed");
}
registerJobHandler<Notice>(NOTICE_JOB, deliverSupportNotice);
