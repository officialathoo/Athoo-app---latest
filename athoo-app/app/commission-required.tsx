import { router } from "expo-router";
import { Button, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AppCard, AppText } from "@/components/design";
import { useAuth } from "@/context/AuthContext";
import { useLang } from "@/context/LanguageContext";
import { useTheme } from "@/context/ThemeContext";

export default function CommissionRequiredScreen() {
  const { user, logout, refreshUser } = useAuth();
  const { translate: tr } = useLang();
  const { theme } = useTheme();
  const amount = Number(user?.pendingCommission ?? 0).toLocaleString();

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <AppCard style={styles.card}>
        <AppText variant="h2">{tr("Commission payment required")}</AppText>
        <AppText tone="secondary">
          {tr("Provider access is paused. Pay your outstanding commission and submit your receipt to restore access after approval.")}
        </AppText>
        <AppText>{tr("Outstanding commission: Rs. {{amount}}", { amount })}</AppText>
        <View style={styles.actions}>
          <Button title={tr("Pay commission")} onPress={() => router.push("/commission-recovery-payment")} />
          <Button title={tr("Check payment status")} onPress={() => void refreshUser()} />
          <Button title={tr("Sign out")} onPress={() => void logout()} />
        </View>
      </AppCard>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: "center", padding: 20 },
  card: { gap: 12, width: "100%", maxWidth: 480, alignSelf: "center" },
  actions: { gap: 8 },
});
