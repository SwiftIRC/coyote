import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { HAND } from "../../shared/web";
import { colors } from "../theme";

// The reaction control: ✋ raises or lowers your hand (sticky until lowered); the
// caret, or a long-press on ✋, opens the emoji picker. Floats above the control bar
// at the right so the bar keeps its width on a 360 pt phone.
export function ReactButton({ hand, onHand, onPicker }: { hand: boolean; onHand(): void; onPicker(): void }) {
  return (
    <View style={styles.pill}>
      <Pressable
        onPress={onHand}
        onLongPress={onPicker}
        delayLongPress={350}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={hand ? "Lower hand" : "Raise hand"}
        accessibilityState={{ selected: hand }}
        accessibilityHint="Long-press for more reactions"
        style={[styles.hand, hand && styles.raised]}
      >
        <Text style={styles.glyph}>{HAND}</Text>
      </Pressable>
      <Pressable onPress={onPicker} hitSlop={6} accessibilityRole="button" accessibilityLabel="More reactions" style={styles.caret}>
        <Text style={styles.caretText}>▴</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: { flexDirection: "row", alignItems: "stretch", borderRadius: 24, overflow: "hidden", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  hand: { width: 48, height: 46, alignItems: "center", justifyContent: "center" },
  raised: { backgroundColor: colors.accent },
  glyph: { fontSize: 22 },
  caret: { width: 28, alignItems: "center", justifyContent: "center", borderLeftWidth: 1, borderLeftColor: colors.border },
  caretText: { color: colors.text, fontSize: 14 },
});
