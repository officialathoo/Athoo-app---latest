import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { AppState, type AppStateStatus } from "react-native";
import { api, realtime } from "@/services/api";
import { useAuth } from "./AuthContext";

export interface Message {
  id: string;
  chatId: string;
  senderId: string;
  senderName: string;
  text: string;
  isRead: boolean;
  createdAt: string;
  timestamp?: string;
  clientMessageId?: string;
  deliveryStatus?: string;
}

export interface Chat {
  id: string;
  participant1Id: string;
  participant2Id: string;
  participant1Name: string;
  participant2Name: string;
  participant1ProfileImage?: string | null;
  participant2ProfileImage?: string | null;
  participant1ProfileColor?: string | null;
  participant2ProfileColor?: string | null;
  lastMessage?: string;
  lastMessageAt?: string;
  bookingId?: string;
  service?: string;
  createdAt: string;
  unreadCount?: number;
}

interface ChatContextType {
  chats: Chat[];
  messages: Record<string, Message[]>;
  activeChatId: string | null;
  setActiveChatId: (id: string | null) => void;
  sendMessage: (chatId: string, senderId: string, senderName: string, text: string) => Promise<void>;
  getOrCreateChat: (user1Id: string, user1Name: string, user2Id: string, user2Name: string, bookingId?: string, service?: string) => Promise<Chat>;
  markAsRead: (chatId: string, userId: string) => Promise<void>;
  deleteChat: (chatId: string) => Promise<void>;
  getMyChats: (userId: string) => Chat[];
  loadChats: () => Promise<void>;
  loadingChats: boolean;
  loadingMessages: boolean;
}

const ChatContext = createContext<ChatContextType | null>(null);

export function ChatProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  return <AccountChatProvider key={user?.id ?? "anonymous"}>{children}</AccountChatProvider>;
}

function AccountChatProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [chats, setChats] = useState<Chat[]>([]);
  const [messages, setMessages] = useState<Record<string, Message[]>>({});
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [loadingChats, setLoadingChats] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const msgPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chatPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastMsgTimeRef = useRef<Record<string, string>>({});
  const chatsLoadedRef = useRef(false);
  const seenRealtimeMessagesRef = useRef(new Set<string>());
  const chatsInFlightRef = useRef(false);
  const messagesInFlightRef = useRef<Set<string>>(new Set());
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const lastChatsLoadedAtRef = useRef(0);
  const lastMessagesLoadedAtRef = useRef<Record<string, number>>({});

  const loadChats = useCallback(async () => {
    if (!user || appStateRef.current !== "active" || chatsInFlightRef.current) return;
    chatsInFlightRef.current = true;
    try {
      const res = await api.getChats();
      setChats(res.chats as Chat[]);
      lastChatsLoadedAtRef.current = Date.now();
    } catch {
      // Cached chat state remains visible during temporary network failures.
    } finally {
      chatsInFlightRef.current = false;
      if (!chatsLoadedRef.current) {
        chatsLoadedRef.current = true;
        setLoadingChats(false);
      }
    }
  }, [user]);

  useEffect(() => {
    loadChats();
  }, [loadChats]);

  useEffect(() => {
    if (!user) {
      if (chatPollRef.current) clearInterval(chatPollRef.current);
      if (msgPollRef.current) clearInterval(msgPollRef.current);
      chatPollRef.current = null;
      msgPollRef.current = null;
      chatsLoadedRef.current = false;
      chatsInFlightRef.current = false;
      messagesInFlightRef.current.clear();
      lastMsgTimeRef.current = {};
      lastChatsLoadedAtRef.current = 0;
      lastMessagesLoadedAtRef.current = {};
      setChats([]);
      setMessages({});
      setActiveChatId(null);
      setLoadingChats(true);
      setLoadingMessages(false);
      return;
    }
    chatPollRef.current = setInterval(() => {
      if (appStateRef.current === "active") void loadChats();
    }, 120_000);
    return () => { if (chatPollRef.current) clearInterval(chatPollRef.current); };
  }, [user, loadChats, activeChatId]);

  const loadMessages = useCallback(async (chatId: string, showLoading = false) => {
    if (appStateRef.current !== "active" || messagesInFlightRef.current.has(chatId)) return;
    messagesInFlightRef.current.add(chatId);
    if (showLoading) setLoadingMessages(true);
    try {
      // Load recent messages only (last 50) for better performance
      const res = await api.getMessages(chatId, undefined, 50);
      const incoming = res.messages as Message[];
      setMessages((prev) => {
        const existing = prev[chatId] || [];
        // Merge: keep existing optimistic messages not yet confirmed by server,
        // replace with server truth for everything else. Deduplicates by id.
        const serverIds = new Set(incoming.map((m) => m.id));
        const key = (m: Message) => JSON.stringify([m.senderId, m.clientMessageId]);
        const serverClientIds = new Set(incoming.filter((m) => m.clientMessageId).map(key));
        const optimistic = existing.filter((m) => !serverIds.has(m.id) && (m as any)._optimistic && (!m.clientMessageId || !serverClientIds.has(key(m))));
        const previousById = new Map(existing.map((m) => [m.id, m]));
        const reconciled = incoming.map((m) => {
          const previous = previousById.get(m.id);
          if (previous?.isRead || previous?.deliveryStatus === "read") return { ...m, isRead: true, deliveryStatus: "read" };
          if (previous?.deliveryStatus === "delivered" && m.deliveryStatus === "sent" && !m.isRead) return { ...m, deliveryStatus: "delivered" };
          return m;
        });
        const merged = [...reconciled, ...optimistic].sort(
          (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
        );
        return { ...prev, [chatId]: merged };
      });
      lastMessagesLoadedAtRef.current[chatId] = Date.now();
      if (incoming.length > 0) {
        lastMsgTimeRef.current[chatId] = incoming[incoming.length - 1].createdAt;
      }
    } catch {
      // Keep existing messages available when the device is offline.
    } finally {
      messagesInFlightRef.current.delete(chatId);
      if (showLoading) setLoadingMessages(false);
    }
  }, []);

  useEffect(() => {
    if (!activeChatId) {
      if (msgPollRef.current) clearInterval(msgPollRef.current);
      msgPollRef.current = null;
      return;
    }
    const hasExisting = !!(messages[activeChatId]);
    loadMessages(activeChatId, !hasExisting);
    msgPollRef.current = setInterval(() => {
      if (appStateRef.current === "active") void loadMessages(activeChatId);
    }, 60_000);
    return () => { if (msgPollRef.current) clearInterval(msgPollRef.current); };
  }, [activeChatId, loadMessages]);

  // Tell the server which conversation is on screen so it can suppress native
  // push banners/sounds for messages the user is actively reading.
  useEffect(() => {
    realtime.setViewingChat(appStateRef.current === "active" ? activeChatId : null);
    return () => realtime.setViewingChat(null);
  }, [activeChatId]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      appStateRef.current = nextState;
      realtime.setViewingChat(nextState === "active" && user ? activeChatId : null);
      if (nextState !== "active" || !user) return;
      const now = Date.now();
      if (now - lastChatsLoadedAtRef.current >= 60_000) void loadChats();
      if (
        activeChatId &&
        now - Number(lastMessagesLoadedAtRef.current[activeChatId] || 0) >= 30_000
      ) {
        void loadMessages(activeChatId);
      }
    });
    return () => subscription.remove();
  }, [user, activeChatId, loadChats, loadMessages]);

  const getOrCreateChat = useCallback(
    async (
      user1Id: string, user1Name: string,
      user2Id: string, user2Name: string,
      bookingId?: string, service?: string
    ): Promise<Chat> => {
      if (!user) throw new Error("Not logged in");

      const existing = chats.find((candidate) => {
        const participants = new Set([
          candidate.participant1Id,
          candidate.participant2Id,
        ]);
        return participants.has(user1Id) && participants.has(user2Id);
      });

      const request = {
        otherUserId: user2Id,
        otherUserName: user2Name,
        myName: user1Name,
        bookingId,
        service,
      };

      if (existing) {
        void loadMessages(existing.id);

        // Reconcile booking/service/profile metadata in the background without
        // making the user wait to enter an already-known conversation.
        void api.getOrCreateChat(request)
          .then((res) => {
            const refreshed = res.chat as Chat;
            setChats((prev) => {
              const participantIds = new Set([
                refreshed.participant1Id,
                refreshed.participant2Id,
              ]);
              const withoutDuplicatePair = prev.filter((candidate) => {
                if (candidate.id === refreshed.id) return false;
                return !(
                  participantIds.has(candidate.participant1Id) &&
                  participantIds.has(candidate.participant2Id)
                );
              });
              return [refreshed, ...withoutDuplicatePair];
            });
          })
          .catch(() => undefined);

        return existing;
      }

      const res = await api.getOrCreateChat(request);
      const chat = res.chat as Chat;

      setChats((prev) => {
        const participantIds = new Set([
          chat.participant1Id,
          chat.participant2Id,
        ]);
        const withoutDuplicatePair = prev.filter((candidate) => {
          if (candidate.id === chat.id) return false;
          return !(
            participantIds.has(candidate.participant1Id) &&
            participantIds.has(candidate.participant2Id)
          );
        });
        return [chat, ...withoutDuplicatePair];
      });

      // Prefetch history without pretending the room is already visible.
      // The actual focused conversation owns the active-room signal.
      void loadMessages(chat.id);
      return chat;
    },
    [user, chats, loadMessages]
  );

  const sendMessage = useCallback(
    async (chatId: string, _senderId: string, senderName: string, text: string) => {
      // Optimistic: show message immediately with a temp id so the UI feels instant.
      const clientMessageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
      const tempId = `opt_${clientMessageId}`;
      const optimisticMsg: Message & { _optimistic?: boolean } = {
        id: tempId,
        chatId,
        senderId: user?.id || "",
        senderName,
        text,
        isRead: false,
        createdAt: new Date().toISOString(),
        clientMessageId,
        deliveryStatus: "sending",
        _optimistic: true,
      };
      setMessages((prev) => ({
        ...prev,
        [chatId]: [...(prev[chatId] || []), optimisticMsg],
      }));
      try {
        const res = await api.sendMessage(chatId, text, clientMessageId);
        const confirmedMsg = res.message as Message;
        setChats((prev) => prev.map((chat) => chat.id === chatId && (!chat.lastMessageAt || Date.parse(chat.lastMessageAt) <= Date.parse(confirmedMsg.createdAt)) ? { ...chat, lastMessage: confirmedMsg.text, lastMessageAt: confirmedMsg.createdAt } : chat));
        // Replace the optimistic message with the confirmed server message.
        setMessages((prev) => {
          const arr = prev[chatId] || [];
          // Remove temp + any duplicate of the confirmed id, then append confirmed.
          const matches = (m: Message) => m.id === tempId || m.id === confirmedMsg.id || (!!confirmedMsg.clientMessageId && m.senderId === confirmedMsg.senderId && m.clientMessageId === confirmedMsg.clientMessageId);
          const previous = arr.filter(matches);
          const read = confirmedMsg.isRead || confirmedMsg.deliveryStatus === "read" || previous.some((m) => m.isRead || m.deliveryStatus === "read");
          const delivered = confirmedMsg.deliveryStatus === "delivered" || previous.some((m) => m.deliveryStatus === "delivered");
          const reconciled = read ? { ...confirmedMsg, isRead: true, deliveryStatus: "read" } : delivered ? { ...confirmedMsg, deliveryStatus: "delivered" } : confirmedMsg;
          const filtered = arr.filter((m) => !matches(m));
          return { ...prev, [chatId]: [...filtered, reconciled].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) };
        });
      } catch (err) {
        // Rollback: remove the optimistic message so the user knows it failed.
        setMessages((prev) => ({
          ...prev,
          [chatId]: (prev[chatId] || []).filter((m) => m.id !== tempId),
        }));
        throw err; // re-throw so the UI can show an error toast
      }
    },
    [user]
  );

  const markAsRead = useCallback(async (chatId: string, _userId: string) => {
    setChats((prev) => prev.map((chat) => chat.id === chatId ? { ...chat, unreadCount: 0 } : chat));
    setMessages((prev) => ({
      ...prev,
      [chatId]: (prev[chatId] || []).map((message) =>
        message.senderId === user?.id ? message : { ...message, isRead: true, deliveryStatus: "read" }
      ),
    }));
    try {
      await api.markChatRead(chatId);
    } catch {
      void loadChats();
    }
  }, [user?.id, loadChats]);

  const deleteChat = useCallback(async (chatId: string) => {
    try {
      await api.deleteChat(chatId);

      // Immediately remove from local state
      setChats((prev) => prev.filter((c) => c.id !== chatId));
      setMessages((prev) => {
        const newMessages = { ...prev };
        delete newMessages[chatId];
        return newMessages;
      });
      // Clear active chat if it was the deleted one
      if (activeChatId === chatId) {
        setActiveChatId(null);
      }

    } catch (error) {
      throw error; // Re-throw to let the UI handle the error
    }
  }, [activeChatId]);

  // ── Real-time message delivery via WebSocket ───────────────────────────────
  // The server fires chat:message via emitToUser() when a message is sent.
  // We handle it here so messages appear instantly without waiting for the poll.
  // The 15s poll stays as a reliability fallback for reconnection scenarios.
  useEffect(() => {
    if (!user) return;
    const off = realtime.on((msg) => {
      if (msg.type === "profile:updated") {
        const profile = (msg.payload || {}) as {
          userId?: string;
          name?: string;
          profileImage?: string | null;
          profileColor?: string | null;
        };
        if (!profile.userId || !profile.name) return;

        setChats((prev) => prev.map((chat) => ({
          ...chat,
          ...(chat.participant1Id === profile.userId
            ? {
                participant1Name: profile.name,
                participant1ProfileImage: profile.profileImage ?? chat.participant1ProfileImage,
                participant1ProfileColor: profile.profileColor ?? chat.participant1ProfileColor,
              }
            : {}),
          ...(chat.participant2Id === profile.userId
            ? {
                participant2Name: profile.name,
                participant2ProfileImage: profile.profileImage ?? chat.participant2ProfileImage,
                participant2ProfileColor: profile.profileColor ?? chat.participant2ProfileColor,
              }
            : {}),
        })));
        return;
      }

      if (msg.type === "chat:delivered") {
        const chatId = (msg.payload as any)?.chatId as string | undefined;
        const messageId = (msg.payload as any)?.messageId as string | undefined;
        const clientMessageId = (msg.payload as any)?.clientMessageId as string | undefined;
        if (!chatId) return;
        setMessages((prev) => ({
          ...prev,
          [chatId]: (prev[chatId] || []).map((message) =>
            message.senderId === user.id && !message.isRead && message.deliveryStatus !== "read" &&
            (message.id === messageId || (!!clientMessageId && message.clientMessageId === clientMessageId))
              ? { ...message, deliveryStatus: "delivered" }
              : message
          ),
        }));
        return;
      }
      if (msg.type === "chat:read") {
        const chatId = (msg.payload as any)?.chatId as string | undefined;
        const readerId = (msg.payload as any)?.readerId as string | undefined;
        if (!chatId || !readerId) return;
        setMessages((prev) => ({
          ...prev,
          [chatId]: (prev[chatId] || []).map((message) =>
            message.senderId !== readerId
              ? { ...message, isRead: true, deliveryStatus: "read" }
              : message
          ),
        }));
        return;
      }
      if (msg.type !== "chat:message") return;
      const incoming = (msg.payload as any)?.message as Message | undefined;
      const chatId = (msg.payload as any)?.chatId as string | undefined;
      if (!incoming?.id || !chatId) return;
      const eventKey = JSON.stringify([chatId, incoming.id]);
      const seen = seenRealtimeMessagesRef.current;
      if (seen.has(eventKey)) return;
      seen.add(eventKey);
      if (seen.size > 2048) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }

      const viewing = appStateRef.current === "active" && activeChatId === chatId;
      const received = incoming.senderId !== user.id && viewing
        ? { ...incoming, isRead: true, deliveryStatus: "read" }
        : incoming;
      if (incoming.senderId !== user.id && viewing) api.markChatRead(chatId).catch(() => undefined);

      setMessages((prev) => {
        const existing = prev[chatId] || [];
        if (existing.some((m) => m.id === incoming.id)) return prev;
        const filtered = existing.filter(
          (m) => !(m as any)._optimistic || m.senderId !== incoming.senderId || !incoming.clientMessageId || m.clientMessageId !== incoming.clientMessageId
        );
        return { ...prev, [chatId]: [...filtered, received] };
      });

      setChats((prev) => {
        const known = prev.some((chat) => chat.id === chatId);
        if (!known) {
          loadChats().catch(() => undefined);
          return prev;
        }
        return prev.map((chat) => chat.id === chatId
          ? {
              ...chat,
              ...(chat.lastMessageAt && Date.parse(chat.lastMessageAt) > Date.parse(incoming.createdAt) ? {} : { lastMessage: incoming.text, lastMessageAt: incoming.createdAt }),
              unreadCount: incoming.senderId !== user.id && !viewing
                ? (chat.unreadCount || 0) + 1
                : chat.unreadCount || 0,
            }
          : chat
        );
      });
    });
    return off;
  }, [user, loadChats, activeChatId]);


  const getMyChats = useCallback(
    (userId: string) => {
      return chats.filter(
        (c) => c.participant1Id === userId || c.participant2Id === userId
      );
    },
    [chats]
  );

  return (
    <ChatContext.Provider
      value={{
        chats,
        messages,
        activeChatId,
        setActiveChatId,
        sendMessage,
        getOrCreateChat,
        markAsRead,
        deleteChat,
        getMyChats,
        loadChats,
        loadingChats,
        loadingMessages,
      }}
    >
      {children}
    </ChatContext.Provider>
  );
}

export function useChat() {
  const ctx = useContext(ChatContext);
  if (!ctx) throw new Error("useChat must be used within ChatProvider");
  return ctx;
}

