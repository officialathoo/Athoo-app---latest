import { brandConfig } from "@/config/brand";
import React, { useEffect, useRef } from "react";
import { Animated, Image, StyleSheet, Text, View } from "react-native";

export const STARTUP_SPLASH_MS = 1500;

export function StartupSplash() {
  const opacity = useRef(new Animated.Value(0.65)).current;
  useEffect(() => {
    const animation = Animated.timing(opacity, { toValue: 1, duration: 240, useNativeDriver: true });
    animation.start();
    return () => animation.stop();
  }, [opacity]);

  return (
    <View style={styles.overlay} accessibilityLabel="Opening Athoo" accessibilityViewIsModal>
      <Animated.View style={[styles.content, { opacity }]}>
        <View style={styles.orbit} />
        <View style={styles.innerOrbit} />
        <Image source={brandConfig.assets.mark} style={styles.logo} resizeMode="contain" />
        <Text style={styles.name}>{brandConfig.displayName}</Text>
        <Text style={styles.subtitle}>Pakistan’s Home Services</Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFillObject, zIndex: 100, backgroundColor: "#F6F8FC", alignItems: "center", justifyContent: "center" },
  content: { alignItems: "center", justifyContent: "center", width: 270, height: 270 },
  orbit: { position: "absolute", top: 5, width: 245, height: 245, borderRadius: 123, borderWidth: 1, borderColor: "#E0E9FA" },
  innerOrbit: { position: "absolute", top: 23, width: 209, height: 209, borderRadius: 105, borderWidth: 1, borderColor: "#E7EEF9" },
  logo: { width: 104, height: 104, marginBottom: 14 },
  name: { fontSize: 36, fontWeight: "800", color: "#10274C", letterSpacing: -0.8 },
  subtitle: { marginTop: 4, fontSize: 14, color: "#52637D" },
});
