import { ScreenListSkeleton } from "@/components/design/ScreenListSkeleton";
import { apiErrorToMessage } from "@/lib/apiError";
import { AthooTheme } from "@/design/theme";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";
import { Icon } from "@/components/ui/Icon";
import { api } from "@/services/api";
import { LinearGradient } from "expo-linear-gradient";
import { router, useFocusEffect } from "expo-router";
import React, { useCallback, useRef, useState, useMemo } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

interface Withdrawal {
  id: string;
  amount: number;
  accountTitle: string;
  accountNumber: string;
  bankName?: string | null;
  iban?: string | null;
  note?: string | null;
  status: "pending" | "approved" | "rejected" | "paid";
  rejectionNote?: string | null;
  paymentReference?: string | null;
  paidAt?: string | null;
  createdAt: string;
}

function getStatusConfig(theme: AthooTheme): Record<string, { label: string; color: string; bg: string; icon: string }> {
  return {
    pending: { label: "Pending Review", color: theme.colors.warning, bg: theme.colors.warningSoft, icon: "clock" },
    approved: { label: "Approved", color: theme.colors.info, bg: theme.colors.infoSoft, icon: "check-circle" },
    paid: { label: "Paid", color: theme.colors.success, bg: theme.colors.successSoft, icon: "check-circle" },
    rejected: { label: "Rejected", color: theme.colors.danger, bg: theme.colors.dangerSoft, icon: "x-circle" },
  };
}

const WITHDRAWALS_BACKGROUND_REFRESH_MS = 60_000;

export default function WithdrawalRequestsScreen() {
  const { theme } = useTheme();
  const { isUrdu, formatCurrency, formatDate: formatLocalizedDate, translate: tr } = useLang();
  const styles = useMemo(() => createStyles(theme, isUrdu), [theme, isUrdu]);
  const insets = useSafeAreaInsets();
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [amount, setAmount] = useState("");
  const [accountTitle, setAccountTitle] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [bankName, setBankName] = useState("");
  const [iban, setIban] = useState("");
  const [note, setNote] = useState("");
  const requestIdRef = useRef<string | null>(null);
  const submitInFlightRef = useRef(false);
  const loadRequestInFlightRef = useRef(false);
  const withdrawalsLoadedRef = useRef(false);
  const withdrawalsLastLoadedAtRef = useRef(0);

  const load = useCallback(async (
    mode: "initial" | "refresh" | "retry" | "background" | "mutation" = "initial"
  ) => {
    if (loadRequestInFlightRef.current) return;

    loadRequestInFlightRef.current = true;
    if (
      mode === "initial" ||
      (mode === "retry" && !withdrawalsLoadedRef.current)
    ) {
      setLoading(true);
    } else if (mode === "refresh") {
      setRefreshing(true);
    }

    if (mode !== "background") {
      setError(null);
    }

    try {
      const res = await api.getMyWithdrawals();
      setWithdrawals(res.withdrawals || []);
      setError(null);
      withdrawalsLoadedRef.current = true;
      withdrawalsLastLoadedAtRef.current = Date.now();
    } catch (e: any) {
      if (mode !== "background") {
        setError(
          apiErrorToMessage(
            e,
            tr("We couldn't load your withdrawal requests. Please try again.")
          )
        );
      }
    } finally {
      loadRequestInFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, [tr]);

  useFocusEffect(useCallback(() => {
    if (!withdrawalsLoadedRef.current) {
      void load("initial");
      return;
    }

    if (
      Date.now() - withdrawalsLastLoadedAtRef.current >=
      WITHDRAWALS_BACKGROUND_REFRESH_MS
    ) {
      void load("background");
    }
  }, [load]));

  async function handleSubmit() {
    if (submitInFlightRef.current) return;
    const amt = Number(amount.trim());
    if (!/^\d+$/.test(amount.trim()) || !Number.isSafeInteger(amt) || amt < 500 || amt > 2_147_483_647) {
      Alert.alert(tr("Invalid Amount"), tr("Minimum withdrawal amount is Rs. 500."));
      return;
    }
    if (!accountTitle.trim()) {
      Alert.alert(tr("Account title required"), tr("Please enter the account title."));
      return;
    }
    if (!accountNumber.trim()) {
      Alert.alert(tr("Account number required"), tr("Please enter the account or mobile wallet number."));
      return;
    }
    if (!requestIdRef.current) requestIdRef.current = `withdrawal-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    submitInFlightRef.current = true;
    setSubmitting(true);
    try {
      await api.requestWithdrawal({
        amount: amt,
        accountTitle: accountTitle.trim(),
        accountNumber: accountNumber.trim(),
        bankName: bankName.trim() || undefined,
        iban: iban.trim() || undefined,
        note: note.trim() || undefined,
        clientRequestId: requestIdRef.current,
      });
      requestIdRef.current = null;
      Alert.alert(tr("Request Submitted"), tr("Your withdrawal request has been submitted for review."));
      setShowForm(false);
      setAmount("");
      setAccountTitle("");
      setAccountNumber("");
      setBankName("");
      setIban("");
      setNote("");
      void load("mutation");
    } catch (e: any) {
      Alert.alert(tr("Unable to submit request"), apiErrorToMessage(e, tr("We couldn't submit your withdrawal request. Please try again.")));
    } finally {
      submitInFlightRef.current = false;
      setSubmitting(false);
    }
  }

  const hasPending = withdrawals.some((w) => w.status === "pending");

  return (
    <View style={[styles.container, { paddingTop: Platform.OS === "web" ? 0 : insets.top }]}>
      <LinearGradient colors={[theme.colors.primary, theme.colors.primaryPressed]} style={styles.header}>
        <Pressable style={styles.backBtn} onPress={() => router.back()} accessibilityRole="button" accessibilityLabel={tr("Back")}>
          <Icon name={isUrdu ? "arrow-right" : "arrow-left"} size={20} color={theme.colors.onBrand} />
        </Pressable>
        <View>
          <Text style={styles.headerTitle}>{tr("Withdrawal Requests")}</Text>
          <Text style={styles.headerSub}>{tr("Request your earnings payout")}</Text>
        </View>
      </LinearGradient>

      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 24 }]}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load("refresh")} colors={[theme.colors.primary]} />}
        >
          {!showForm ? (
            <Pressable
              style={({ pressed }) => [styles.newBtn, pressed && { opacity: 0.85 }, hasPending && styles.newBtnDisabled]}
              onPress={() => {
                if (hasPending) {
                  Alert.alert(tr("Pending Request"), tr("You already have a pending withdrawal request. Please wait for it to be reviewed."));
                  return;
                }
                setShowForm(true);
              }}
            >
              <Icon name="plus" size={18} color={theme.colors.onBrand} />
              <Text style={styles.newBtnText}>{tr("New Withdrawal Request")}</Text>
            </Pressable>
          ) : (
            <View style={styles.form}>
              <View style={styles.formHeader}>
                <Text style={styles.formTitle}>{tr("New Withdrawal Request")}</Text>
                <Pressable onPress={() => setShowForm(false)} style={styles.closeBtn} accessibilityRole="button" accessibilityLabel={tr("Close")}>
                  <Icon name="x" size={20} color={theme.colors.textSecondary} />
                </Pressable>
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{tr("Amount (Rs.) *")}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={tr("Minimum Rs. 500")}
                  keyboardType="numeric"
                  value={amount}
                  onChangeText={setAmount}
                />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{tr("Account Title *")}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={tr("e.g. Muhammad Ali")}
                  value={accountTitle}
                  onChangeText={setAccountTitle}
                />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{tr("Account Number / EasyPaisa / JazzCash *")}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={tr("Account number or mobile wallet number")}
                  keyboardType="phone-pad"
                  value={accountNumber}
                  onChangeText={setAccountNumber}
                />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{tr("Bank Name (optional)")}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={tr("e.g. Meezan Bank, EasyPaisa, JazzCash")}
                  value={bankName}
                  onChangeText={setBankName}
                />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{tr("IBAN (optional)")}</Text>
                <TextInput
                  style={styles.input}
                  placeholder="PK36 MEZN 0001 2345 0702 5307"
                  value={iban}
                  onChangeText={setIban}
                  autoCapitalize="characters"
                />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{tr("Note (optional)")}</Text>
                <TextInput
                  style={[styles.input, styles.textarea]}
                  placeholder={tr("Any additional information for the admin")}
                  value={note}
                  onChangeText={setNote}
                  multiline
                  numberOfLines={3}
                  textAlignVertical="top"
                />
              </View>
              <Pressable
                style={({ pressed }) => [styles.submitBtn, pressed && { opacity: 0.85 }, submitting && { opacity: 0.6 }]}
                onPress={handleSubmit}
                disabled={submitting}
              >
                {submitting ? (
                  <ActivityIndicator color={theme.colors.onBrand} size="small" />
                ) : (
                  <>
                    <Icon name="send" size={16} color={theme.colors.onBrand} />
                    <Text style={styles.submitBtnText}>{tr("Submit Request")}</Text>
                  </>
                )}
              </Pressable>
            </View>
          )}

          {loading ? (
            <ScreenListSkeleton label={tr("Loading withdrawals…")} />
          ) : error ? (
            <View style={styles.emptyBox}>
              <View style={[styles.emptyIcon, { backgroundColor: theme.colors.dangerSoft }]}>
                <Icon name="alert-circle" size={32} color={theme.colors.danger} />
              </View>
              <Text style={[styles.emptyTitle, { color: theme.colors.danger }]}>{tr("Failed to Load")}</Text>
              <Text style={styles.emptySub}>{error}</Text>
              <Pressable onPress={() => void load("retry")} style={{ marginTop: 14, paddingVertical: 10, paddingHorizontal: 28, backgroundColor: theme.colors.primary, borderRadius: 12 }}>
                <Text style={{ color: theme.colors.white, fontWeight: "600", fontSize: 14 }}>{tr("Retry")}</Text>
              </Pressable>
            </View>
          ) : withdrawals.length === 0 ? (
            <View style={styles.emptyBox}>
              <View style={styles.emptyIcon}>
                <Icon name="credit-card" size={32} color={theme.colors.textSecondary} />
              </View>
              <Text style={styles.emptyTitle}>{tr("No Withdrawal Requests")}</Text>
              <Text style={styles.emptySub}>{tr("Submit your first withdrawal request above.")}</Text>
            </View>
          ) : (
            <View style={styles.list}>
              <Text style={styles.sectionLabel}>{tr("Request History")}</Text>
              {withdrawals.map((w) => {
                const statusConfig = getStatusConfig(theme);
                const cfg = statusConfig[w.status] || statusConfig.pending;
                return (
                  <View key={w.id} style={styles.card}>
                    <View style={styles.cardTop}>
                      <View>
                        <Text style={styles.cardAmount}>{formatCurrency(w.amount)}</Text>
                        <Text style={styles.cardDate}>{formatLocalizedDate(w.createdAt)}</Text>
                      </View>
                      <View style={[styles.statusBadge, { backgroundColor: cfg.bg }]}>
                        <Icon name={cfg.icon as never} size={12} color={cfg.color} />
                        <Text style={[styles.statusText, { color: cfg.color }]}>{tr(cfg.label)}</Text>
                      </View>
                    </View>
                    <View style={styles.cardDetails}>
                      <Icon name="credit-card" size={14} color={theme.colors.textSecondary} />
                      <Text style={styles.cardDetailText}>{w.accountTitle} · {w.bankName ? `${w.bankName} · ` : ""}{w.accountNumber}</Text>
                    </View>
                    {w.iban && (
                      <View style={styles.cardDetails}>
                        <Icon name="hash" size={14} color={theme.colors.textSecondary} />
                        <Text style={styles.cardDetailText}>{w.iban}</Text>
                      </View>
                    )}
                    {w.status === "rejected" && w.rejectionNote && (
                      <View style={styles.noteBox}>
                        <Icon name="alert-circle" size={13} color={theme.colors.danger} />
                        <Text style={[styles.noteText, { color: theme.colors.danger }]}>{w.rejectionNote}</Text>
                      </View>
                    )}
                    {w.status === "paid" && w.paymentReference && (
                      <View style={styles.noteBox}>
                        <Icon name="check-circle" size={13} color={theme.colors.success} />
                        <Text style={[styles.noteText, { color: theme.colors.success }]}>{tr("Reference")}: {w.paymentReference}</Text>
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

function createStyles(theme: AthooTheme, isUrdu: boolean) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.surfaceAlt },
  header: {
    flexDirection: isUrdu ? "row-reverse" : "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 16,
    paddingTop: 12,
  },
  backBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: "rgba(255,255,255,0.2)",
    alignItems: "center",
    justifyContent: "center",
  },
  headerTitle: { fontSize: 18, fontWeight: "700", color: theme.colors.onBrand },
  headerSub: { fontSize: 12, color: "rgba(255,255,255,0.75)", marginTop: 2 },
  scroll: { width: "100%", maxWidth: 760, alignSelf: "center", flex: 1 },
  scrollContent: { width: "100%", maxWidth: 760, alignSelf: "center", padding: 14, gap: 12},
  newBtn: {
    flexDirection: isUrdu ? "row-reverse" : "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: theme.colors.primary,
    borderRadius: 12,
    paddingVertical: 12,
  },
  newBtnDisabled: { opacity: 0.5 },
  newBtnText: { fontSize: 15, fontWeight: "700", color: theme.colors.onBrand },
  form: {
    backgroundColor: theme.colors.surface,
    borderRadius: 14,
    padding: 14,
    gap: 12,
    shadowColor: theme.colors.shadow,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.04,
    shadowRadius: 8,
    elevation: 1,
  },
  formHeader: { flexDirection: isUrdu ? "row-reverse" : "row", alignItems: "center", justifyContent: "space-between" },
  formTitle: { fontSize: 16, fontWeight: "700", color: theme.colors.text },
  closeBtn: { width: 38, height: 38, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surfaceAlt },
  field: { gap: 6 },
  label: { fontSize: 12, fontWeight: "600", color: theme.colors.textSecondary, textTransform: "uppercase", letterSpacing: 0.5 },
  input: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: theme.colors.text,
    backgroundColor: theme.colors.input,
  },
  textarea: { height: 72, paddingTop: 11 },
  submitBtn: {
    flexDirection: isUrdu ? "row-reverse" : "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: theme.colors.primary,
    borderRadius: 12,
    paddingVertical: 12,
    marginTop: 4,
  },
  submitBtnText: { fontSize: 15, fontWeight: "700", color: theme.colors.onBrand },
  loadingBox: { alignItems: "center", paddingVertical: 36, gap: 12 },
  loadingText: { fontSize: 14, color: theme.colors.textSecondary },
  emptyBox: { alignItems: "center", paddingVertical: 36, gap: 10 },
  emptyIcon: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: theme.colors.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  emptyTitle: { fontSize: 16, fontWeight: "700", color: theme.colors.text },
  emptySub: { fontSize: 13, color: theme.colors.textSecondary, textAlign: "center" },
  list: { gap: 10},
  sectionLabel: { fontSize: 12, fontWeight: "700", color: theme.colors.textSecondary, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 },
  card: {
    backgroundColor: theme.colors.surface,
    borderRadius: 14,
    padding: 14,
    gap: 7,
    shadowColor: theme.colors.shadow,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.035,
    shadowRadius: 4,
    elevation: 1,
  },
  cardTop: { flexDirection: isUrdu ? "row-reverse" : "row", alignItems: "center", justifyContent: "space-between" },
  cardAmount: { fontSize: 18, fontWeight: "800", color: theme.colors.text },
  cardDate: { fontSize: 12, color: theme.colors.textSecondary, marginTop: 2 },
  statusBadge: {
    flexDirection: isUrdu ? "row-reverse" : "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
  },
  statusText: { fontSize: 12, fontWeight: "600" },
  cardDetails: { flexDirection: isUrdu ? "row-reverse" : "row", alignItems: "center", gap: 6 },
  cardDetailText: { fontSize: 13, color: theme.colors.textSecondary, flex: 1 },
  noteBox: {
    flexDirection: isUrdu ? "row-reverse" : "row",
    alignItems: "flex-start",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: theme.colors.warningSoft,
  },
  noteText: { fontSize: 12, flex: 1, lineHeight: 17 },
  });
}

