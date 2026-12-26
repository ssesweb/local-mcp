import React, { useEffect, useRef } from "react";
import { Animated, Easing } from "react-native";
import { Circle, Path, Svg } from "react-native-svg";

export function RunningSpinnerArc({
  size = 14,
  color = "#dfb053",
}: {
  readonly size?: number;
  readonly color?: string;
}) {
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 1050,
        easing: Easing.linear,
        useNativeDriver: true,
      })
    );
    loop.start();
    return () => {
      loop.stop();
      spin.setValue(0);
    };
  }, [spin]);

  const rotate = spin.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  return (
    <Animated.View style={{ width: size, height: size, transform: [{ rotate }] }}>
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Circle cx={12} cy={12} r={9} stroke={color} strokeWidth={2.2} opacity={0.26} />
        <Path d="M12 3a9 9 0 0 1 7.79 13.5" stroke={color} strokeWidth={2.2} strokeLinecap="round" />
      </Svg>
    </Animated.View>
  );
}
