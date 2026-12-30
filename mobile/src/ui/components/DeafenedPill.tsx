import React from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { colors } from "../theme";

// Always visible while deafened, even with the controls hidden: silence with no
// explanation looks like a broken call. Tapping it turns the sound back on.
export function DeafenedPill({ bottom, onPress }: { bottom: number; onPress(): void }) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={{ left: 8, right: 8 }}
      accessibilityRole="button"
      accessibilityLabel="Deafened. Tap to hear everyone"
      style={[styles.pill, { bottom }]}
    >
      <Text style={styles.text}>🔇 Deafened · Tap to hear</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: { position: "absolute", alignSelf: "center", backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, paddingHorizontal: 16, paddingVertical: 8, borderRadius: 18 },
  text: { color: colors.text, fontSize: 15, fontWeight: "600" },
});
