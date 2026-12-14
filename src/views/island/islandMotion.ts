import type { Transition } from 'framer-motion';

const openRadius = { type: 'spring', stiffness: 900, damping: 38 } as const;
const closeRadius = { type: 'spring', stiffness: 950, damping: 46 } as const;

export const OPEN_SPRING: Transition = {
  width: { type: 'spring', stiffness: 400, damping: 30 },
  height: { type: 'spring', stiffness: 440, damping: 28 },
  y: { type: 'spring', stiffness: 420, damping: 32 },
  scale: { type: 'spring', stiffness: 520, damping: 32 },
  borderTopLeftRadius: openRadius,
  borderTopRightRadius: openRadius,
  borderBottomLeftRadius: openRadius,
  borderBottomRightRadius: openRadius,
};

export const CLOSE_SPRING: Transition = {
  width: { type: 'spring', stiffness: 520, damping: 42 },
  height: { type: 'spring', stiffness: 540, damping: 44 },
  y: { type: 'spring', stiffness: 480, damping: 38 },
  scale: { type: 'spring', stiffness: 560, damping: 38 },
  borderTopLeftRadius: closeRadius,
  borderTopRightRadius: closeRadius,
  borderBottomLeftRadius: closeRadius,
  borderBottomRightRadius: closeRadius,
};

export const peekDelay = 80;
