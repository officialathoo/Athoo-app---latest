import React from "react";
import { View } from "react-native";
import Svg, { Circle, Path } from "react-native-svg";

/** A real coordinate-anchored pin, rendered by JS on both old APKs and native MapLibre. */
export function LocationPin({ color, width = 36, height = 46 }: { color: string; width?: number; height?: number }) {
  return (
    <View collapsable={false} style={{ width, height }} >
      <Svg width={width} height={height} viewBox="0 0 36 46">
        <Path d="M18 1.8C9.1 1.8 2 8.8 2 17.7c0 10 10.5 20.7 16 26.5 5.5-5.8 16-16.5 16-26.5C34 8.8 26.9 1.8 18 1.8Z" fill={color} stroke="#ffffff" strokeWidth={2.5} strokeLinejoin="round" />
        <Circle cx={18} cy={17} r={6} fill="#ffffff" />
      </Svg>
    </View>
  );
}
