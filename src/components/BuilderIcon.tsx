import Svg, { Circle, G, Path, Rect } from 'react-native-svg';

const VIEW = 48;

/** Builder freighter in parent SVG space. Nose faces up, same as the fighter. */
export function BuilderShipGlyph({ x, y, size }: { x: number; y: number; size: number }) {
  return (
    <G transform={`translate(${x}, ${y}) scale(${size / VIEW})`}>
      <Path
        d="M14 22 L4 38 L16 34 Z"
        fill="#9a6a2e"
        stroke="#111111"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      <Path
        d="M34 22 L44 38 L32 34 Z"
        fill="#9a6a2e"
        stroke="#111111"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      <Path
        d="M18 8 C18 4 30 4 30 8 L30 16 L18 16 Z"
        fill="#8a5a24"
        stroke="#111111"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      <Rect
        x="17"
        y="15"
        width="14"
        height="16"
        rx="2"
        fill="#e8d2a8"
        stroke="#111111"
        strokeWidth="2.2"
      />
      <Circle cx="24" cy="23" r="3.2" fill="#4aa3ff" stroke="#111111" strokeWidth="1.8" />
      <Path
        d="M18 30 C18 36 30 36 30 30 L30 34 C30 40 18 40 18 34 Z"
        fill="#9a6a2e"
        stroke="#111111"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      <Path
        d="M24 39 L20 46 L24 43.5 L28 46 Z"
        fill="#f5d23a"
        stroke="#111111"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </G>
  );
}

const DEFAULT_SIZE = 22;
const DEFAULT_ROTATION_DEG = 45;

export function BuilderIcon({
  size = DEFAULT_SIZE,
  rotationDeg = DEFAULT_ROTATION_DEG,
}: {
  size?: number;
  rotationDeg?: number;
}) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox={`0 0 ${VIEW} ${VIEW}`}
      style={{ transform: [{ rotate: `${rotationDeg}deg` }] }}
    >
      <BuilderShipGlyph x={0} y={0} size={VIEW} />
    </Svg>
  );
}
