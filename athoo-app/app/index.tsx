import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useTheme } from "@/context/ThemeContext";

export default function Index() {
  const { theme } = useTheme();
  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <ActivityIndicator accessibilityLabel="Restoring session" color={theme.colors.primary} />
    </View>
  );
}

const styles = StyleSheet.create({ container: { flex: 1, alignItems: "center", justifyContent: "center" } });
