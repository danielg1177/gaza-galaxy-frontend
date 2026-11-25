import Svg, { Circle, G, Path, Rect } from 'react-native-svg';

const VIEW = 48;

const PALETTE = {
  normal: {
    underside: '#3a4558',
    deck: '#8a96a8',
    ring: '#c5ced8',
    core: '#4aa3ff',
    barrel: '#6a7688',
    mount: '#9aa6b4',
  },
  muted: {
    underside: '#5a5a5a',
    deck: '#7a7a7a',
    ring: '#9a9a9a',
    core: '#8a8a8a',
    barrel: '#6e6e6e',
    mount: '#8a8a8a',
  },
} as const;

/**
 * Orbital defense turret for parent SVG space.
 * Compact gun platform — readable at map marker and modal sizes.
 */
export function TurretGlyph({
  x,
  y,
  size,
  muted = false,
}: {
  x: number;
  y: number;
  size: number;
  muted?: boolean;
}) {
  const colors = muted ? PALETTE.muted : PALETTE.normal;
  return (
    <G transform={`translate(${x}, ${y}) scale(${size / VIEW})`}>
      <Path
        d="M10 34 L24 40 L38 34 L38 30 L24 36 L10 30 Z"
        fill={colors.underside}
        stroke="#111111"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <Path
        d="M10 30 L24 36 L38 30 L38 26 L24 32 L10 26 Z"
        fill={colors.deck}
        stroke="#111111"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <Circle cx="24" cy="24" r="8" fill={colors.ring} stroke="#111111" strokeWidth="2.2" />
      <Circle cx="24" cy="24" r="3.5" fill={colors.core} stroke="#111111" strokeWidth="1.8" />
      <Path
        d="M26 18 L40 8 L42 11 L30 20 Z"
        fill={colors.barrel}
        stroke="#111111"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <Rect
        x="27"
        y="16"
        width="6"
        height="7"
        rx="1.5"
        fill={colors.mount}
        stroke="#111111"
        strokeWidth="1.8"
      />
    </G>
  );
}

const DEFAULT_SIZE = 28;

export function TurretIcon({
  size = DEFAULT_SIZE,
  muted = false,
}: {
  size?: number;
  muted?: boolean;
}) {
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${VIEW} ${VIEW}`}>
      <TurretGlyph x={0} y={0} size={VIEW} muted={muted} />
    </Svg>
  );
}
