import { parsePlainText } from "../lib/contentSecurity";
import crypto from "crypto";
import { Router } from "express";
import type { Response } from "express";
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { bookingsTable, chatsTable, messagesTable, usersTable } from "@workspace/db/schema";
import { logger } from "../lib/logger";
import { requireAuth, type AuthRequest } from "../middlewares/auth";
import { emitToUser, isUserViewingChat } from "../lib/eventBus";
import { notifyUser } from "../lib/notifications";
import { chatPairKey } from "../lib/publicIds";
import { normalizeStoredObjectPath, safeUploadName } from "../lib/storageSecurity";
import { getUploadSecurityRecord, isCleanOwnedUploadObjectPath } from "../lib/verifiedUploads";

const router = Router();
const generateId = () => crypto.randomUUID();

function isParticipant(chat: typeof chatsTable.$inferSelect, userId: string) {
  return chat.participant1Id === userId || chat.participant2Id === userId;
}

async function hydrateChatParticipants<T extends typeof chatsTable.$inferSelect>(chats: T[]) {
  if (!chats.length) return [];

  const participantIds = Array.from(new Set(
    chats.flatMap((chat) => [chat.participant1Id, chat.participant2Id]),
  ));
  const participants = await db
    .select({
      id: usersTable.id,
      name: usersTable.name,
      profileImage: usersTable.profileImage,
      profileColor: usersTable.profileColor,
    })
    .from(usersTable)
    .where(inArray(usersTable.id, participantIds));
  const byId = new Map(participants.map((participant) => [participant.id, participant]));

  return chats.map((chat) => {
    const participant1 = byId.get(chat.participant1Id);
    const participant2 = byId.get(chat.participant2Id);
    return {
      ...chat,
      participant1Name: participant1?.name || chat.participant1Name,
      participant2Name: participant2?.name || chat.participant2Name,
      participant1ProfileImage: participant1?.profileImage || null,
      participant2ProfileImage: participant2?.profileImage || null,
      participant1ProfileColor: participant1?.profileColor || null,
      participant2ProfileColor: participant2?.profileColor || null,
    };
  });
}

router.get("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const cursor = req.query.cursor ? new Date(String(req.query.cursor)) : null;
    if (cursor && Number.isNaN(cursor.getTime())) return res.status(400).json({ error: "Invalid chat cursor" });
    const visible = or(
      and(eq(chatsTable.participant1Id, userId), isNull(chatsTable.participant1HiddenAt)),
      and(eq(chatsTable.participant2Id, userId), isNull(chatsTable.participant2HiddenAt)),
    );
    const where = cursor ? and(visible, lt(chatsTable.lastMessageAt, cursor)) : visible;
    const rows = await db.select().from(chatsTable).where(where).orderBy(desc(chatsTable.lastMessageAt)).limit(limit + 1);
    const hasMore = rows.length > limit;
    const visibleChats = hasMore ? rows.slice(0, limit) : rows;
    const chatIds = visibleChats.map((chat) => chat.id);
    const unreadRows = chatIds.length
      ? await db
          .select({ chatId: messagesTable.chatId, unreadCount: sql<number>`count(*)::int` })
          .from(messagesTable)
          .where(and(
            inArray(messagesTable.chatId, chatIds),
            ne(messagesTable.senderId, userId),
            eq(messagesTable.isRead, false),
          ))
          .groupBy(messagesTable.chatId)
      : [];
    const unreadByChat = new Map(unreadRows.map((row) => [row.chatId, Number(row.unreadCount) || 0]));
    const hydratedChats = await hydrateChatParticipants(visibleChats);
    const chats = hydratedChats.map((chat) => ({ ...chat, unreadCount: unreadByChat.get(chat.id) || 0 }));
    const nextCursor = hasMore && visibleChats.length ? visibleChats[visibleChats.length - 1]?.lastMessageAt?.toISOString() || null : null;
    return res.json({ chats, hasMore, nextCursor });
  } catch (error) {
    logger.error({ err: error }, "chat list error");
    return res.status(500).json({ error: "Failed to load chats" });
  }
});

router.post("/", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const otherUserId = String(req.body?.otherUserId || "").trim();
    const bookingId = req.body?.bookingId ? String(req.body.bookingId) : null;
    if (!otherUserId || otherUserId === userId) return res.status(400).json({ error: "A valid otherUserId is required" });

    const [me, other] = await Promise.all([
      db.query.usersTable.findFirst({ where: eq(usersTable.id, userId) }),
      db.query.usersTable.findFirst({ where: eq(usersTable.id, otherUserId) }),
    ]);
    if (!me || !other || other.isBlocked || other.isDeactivated || other.accountStatus === "deleted") {
      return res.status(404).json({ error: "Chat participant is unavailable" });
    }

    let service = req.body?.service ? String(req.body.service) : null;
    if (bookingId) {
      const booking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, bookingId) });
      if (!booking) return res.status(404).json({ error: "Booking not found" });
      const participants = new Set([booking.customerId, booking.providerId].filter(Boolean));
      if (!participants.has(userId) || !participants.has(otherUserId)) {
        return res.status(403).json({ error: "Chat participants must belong to this booking" });
      }
      service = booking.service || service;
    }

    const pairKey = chatPairKey(userId, otherUserId);
    const existing = await db.query.chatsTable.findFirst({ where: eq(chatsTable.pairKey, pairKey) });
    if (existing) {
      const update = {
        ...(existing.participant1Id === userId ? { participant1HiddenAt: null } : { participant2HiddenAt: null }),
        // Preserve the first meaningful booking/service context, but never fork
        // a second conversation for another booking between the same people.
        ...(!existing.bookingId && bookingId ? { bookingId } : {}),
        ...(!existing.service && service ? { service } : {}),
        updatedAt: new Date(),
      };
      const [updated] = await db.update(chatsTable).set(update).where(eq(chatsTable.id, existing.id)).returning();
      const candidate = updated || { ...existing, ...update };
      const [hydrated] = await hydrateChatParticipants([candidate]);
      return res.json({ chat: hydrated || candidate });
    }

    const chat = {
      id: generateId(), pairKey, participant1Id: userId, participant2Id: otherUserId,
      participant1Name: me.name, participant2Name: other.name, bookingId, service,
    };
    const inserted = await db.insert(chatsTable).values(chat).onConflictDoNothing({ target: chatsTable.pairKey }).returning();
    if (inserted[0]) {
      const [hydrated] = await hydrateChatParticipants([inserted[0]]);
      return res.status(201).json({ chat: hydrated || inserted[0] });
    }

    // A concurrent profile/booking open may win the unique-pair race. Return
    // that canonical chat instead of exposing a transient conflict to mobile.
    const canonical = await db.query.chatsTable.findFirst({ where: eq(chatsTable.pairKey, pairKey) });
    if (canonical) {
      const [hydrated] = await hydrateChatParticipants([canonical]);
      return res.json({ chat: hydrated || canonical });
    }
    return res.status(409).json({ error: "Conversation could not be created" });
  } catch (error) {
    logger.error({ err: error }, "chat create error");
    return res.status(500).json({ error: "Failed to create chat" });
  }
});

router.get("/:chatId/messages", requireAuth, async (req: AuthRequest, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const userId = req.user!.userId;
    const chatId = String(req.params.chatId);
    const chat = await db.query.chatsTable.findFirst({ where: eq(chatsTable.id, chatId) });
    if (!chat) return res.status(404).json({ error: "Chat not found" });
    if (!isParticipant(chat, userId)) return res.status(403).json({ error: "Not a participant of this chat" });

    const limitNum = Math.min(Math.max(parseInt(String(req.query.limit || "50"), 10) || 50, 1), 100);
    let whereCondition: any = eq(messagesTable.chatId, chatId);
    if (req.query.since) {
      const sinceDate = new Date(String(req.query.since));
      if (Number.isNaN(sinceDate.getTime())) return res.status(400).json({ error: "Invalid since timestamp" });
      whereCondition = and(whereCondition, sql`${messagesTable.createdAt} > ${sinceDate}`);
    }
    const order = req.query.since ? asc : desc;
    const messages = await db.select().from(messagesTable).where(whereCondition)
      .orderBy(order(messagesTable.createdAt), order(messagesTable.id)).limit(limitNum);
    if (!req.query.since) messages.reverse();
    return res.json({ messages, chatLocked: chat.isLocked, lockedReason: chat.lockedReason || null });
  } catch (error) {
    logger.error({ err: error }, "messages list error");
    return res.status(500).json({ error: "Failed to load messages" });
  }
});

router.post("/:chatId/messages", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const chatId = String(req.params.chatId);
    const normalizedText = parsePlainText(req.body?.text ?? "", { max: 4000, multiline: true });
    const rawMediaUrl = parsePlainText(req.body?.mediaUrl ?? "", { max: 500 });
    const requestedName = parsePlainText(req.body?.fileName ?? "", { max: 255 });
    if (normalizedText === null || rawMediaUrl === null || requestedName === null) {
      return res.status(400).json({ error: "Invalid message text or attachment" });
    }
    const mediaUrl = normalizeStoredObjectPath(rawMediaUrl);
    const clientMessageId = typeof req.body?.clientMessageId === "string" ? req.body.clientMessageId.trim() : "";
    if (!normalizedText && !mediaUrl) return res.status(400).json({ error: "Message text or attachment is required" });
    if (!clientMessageId || clientMessageId.length > 120 || !/^[A-Za-z0-9._:-]+$/.test(clientMessageId)) {
      return res.status(400).json({ error: "A valid clientMessageId is required" });
    }
    if (rawMediaUrl && (!mediaUrl || mediaUrl.length > 500 || !(await isCleanOwnedUploadObjectPath(mediaUrl, userId, ["shared"])))) {
      return res.status(400).json({ error: "Chat attachments must pass Athoo security scanning before use" });
    }
    const mediaRecord = mediaUrl ? await getUploadSecurityRecord(mediaUrl) : null;

    const chat = await db.query.chatsTable.findFirst({ where: eq(chatsTable.id, chatId) });
    if (!chat) return res.status(404).json({ error: "Chat not found" });
    if (!isParticipant(chat, userId)) return res.status(403).json({ error: "Not a participant of this chat" });
    if (chat.isLocked) return res.status(423).json({ error: chat.lockedReason || "This conversation is locked by Athoo support" });

    const existing = await db.query.messagesTable.findFirst({ where: and(
      eq(messagesTable.chatId, chatId), eq(messagesTable.senderId, userId), eq(messagesTable.clientMessageId, clientMessageId),
    ) });
    if (existing) return res.json({ message: existing, duplicate: true });

    const [currentSender] = await db
      .select({ name: usersTable.name })
      .from(usersTable)
      .where(eq(usersTable.id, userId))
      .limit(1);
    const senderName =
      currentSender?.name ||
      (chat.participant1Id === userId ? chat.participant1Name : chat.participant2Name);

    const message = {
      id: generateId(), chatId, senderId: userId,
      senderName,
      text: normalizedText || "Attachment", mediaUrl: mediaUrl || null,
      mediaType: mediaRecord?.detectedContentType || null,
      fileName: mediaUrl ? safeUploadName(requestedName || mediaUrl.split("/").pop() || "attachment") : null,
      deliveryStatus: "sent", clientMessageId,
    };
    const recipientId = chat.participant1Id === userId ? chat.participant2Id : chat.participant1Id;
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`select id from chats where id = ${chatId} for update`);
      const current = await tx.query.chatsTable.findFirst({ where: eq(chatsTable.id, chatId) });
      if (!current || !isParticipant(current, userId)) return { kind: "unavailable" as const };
      if (current.isLocked) return { kind: "locked" as const, reason: current.lockedReason };
      const inserted = await tx.insert(messagesTable).values(message).onConflictDoNothing().returning();
      if (!inserted.length) {
        const duplicate = await tx.query.messagesTable.findFirst({ where: and(
          eq(messagesTable.chatId, chatId), eq(messagesTable.senderId, userId), eq(messagesTable.clientMessageId, clientMessageId),
        ) });
        return { kind: "duplicate" as const, duplicate };
      }
      await tx.update(chatsTable).set({
      lastMessage: normalizedText || "Attachment", lastMessageAt: new Date(), updatedAt: new Date(),
      ...(chat.participant1Id === recipientId ? { participant1HiddenAt: null } : { participant2HiddenAt: null }),
      ...(chat.participant1Id === userId
        ? { participant1HiddenAt: null, participant1Name: senderName }
        : { participant2HiddenAt: null, participant2Name: senderName }),
    }).where(eq(chatsTable.id, chatId));
      return { kind: "inserted" as const };
    });
    if (result.kind === "unavailable") return res.status(403).json({ error: "Chat unavailable" });
    if (result.kind === "locked") return res.status(423).json({ error: result.reason || "This conversation is locked by Athoo support" });
    if (result.kind === "duplicate") {
      if (result.duplicate) return res.json({ message: result.duplicate, duplicate: true });
      return res.status(409).json({ error: "Message could not be committed" });
    }

    const liveRecipientConnections = emitToUser(recipientId, "chat:message", { message, chatId });
    if (liveRecipientConnections > 0) {
      const [delivered] = await db.update(messagesTable).set({ deliveryStatus: "delivered" }).where(and(eq(messagesTable.id, message.id), eq(messagesTable.deliveryStatus, "sent"))).returning({ deliveryStatus: messagesTable.deliveryStatus });
      if (delivered) {
        message.deliveryStatus = delivered.deliveryStatus;
        emitToUser(userId, "chat:delivered", { chatId, messageId: message.id, clientMessageId });
      } else {
        const current = await db.query.messagesTable.findFirst({ where: eq(messagesTable.id, message.id), columns: { deliveryStatus: true } });
        if (current) message.deliveryStatus = current.deliveryStatus;
      }
    }
    emitToUser(userId, "chat:message", { message, chatId });
    notifyUser({
      userId: recipientId,
      title: `New message from ${message.senderName}`,
      body: normalizedText ? normalizedText.slice(0, 120) : "Sent an attachment",
      type: "chat", link: `/chat/${chat.id}`,
      data: { chatId: chat.id, senderId: userId, senderName: message.senderName },
      suppressNativeAlert: isUserViewingChat(recipientId, chat.id),
    }).catch(() => undefined);

    return res.status(201).json({ message, duplicate: false });
  } catch (error) {
    logger.error({ err: error }, "message send error");
    return res.status(500).json({ error: "Failed to send message" });
  }
});

router.post("/:chatId/read", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const chatId = String(req.params.chatId);
    const userId = req.user!.userId;
    const chat = await db.query.chatsTable.findFirst({ where: eq(chatsTable.id, chatId) });
    if (!chat) return res.status(404).json({ error: "Chat not found" });
    if (!isParticipant(chat, userId)) return res.status(403).json({ error: "Not a participant of this chat" });
    await db.update(messagesTable).set({ isRead: true, deliveryStatus: "read" }).where(and(
      eq(messagesTable.chatId, chatId), ne(messagesTable.senderId, userId), eq(messagesTable.isRead, false),
    ));
    const otherUserId = chat.participant1Id === userId ? chat.participant2Id : chat.participant1Id;
    emitToUser(otherUserId, "chat:read", { chatId, readerId: userId, ts: Date.now() });
    return res.json({ success: true });
  } catch (error) {
    logger.error({ err: error }, "chat read error");
    return res.status(500).json({ error: "Failed to mark as read" });
  }
});

// Hides a conversation only for the requesting participant. Shared evidence is retained.
router.delete("/:chatId", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const chatId = String(req.params.chatId);
    const chat = await db.query.chatsTable.findFirst({ where: eq(chatsTable.id, chatId) });
    if (!chat) return res.status(404).json({ error: "Chat not found" });
    if (!isParticipant(chat, userId)) return res.status(403).json({ error: "Not a participant of this chat" });
    await db.update(chatsTable).set(chat.participant1Id === userId
      ? { participant1HiddenAt: new Date(), updatedAt: new Date() }
      : { participant2HiddenAt: new Date(), updatedAt: new Date() }
    ).where(eq(chatsTable.id, chatId));
    return res.json({ success: true, message: "Conversation hidden from your chat list" });
  } catch (error) {
    logger.error({ err: error }, "chat hide error");
    return res.status(500).json({ error: "Failed to hide chat" });
  }
});

export default router;
