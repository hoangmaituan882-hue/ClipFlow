import type { Transition } from 'framer-motion';

const openRadius = { type: 'spring', stiffness: 900, damping: 38 } as const;
const closeRadius = { type: 'spring', stiffness: 520, damping: 40 } as const;
const detachTopRadius = { type: 'spring', stiffness: 360, damping: 34, delay: 0.035 } as const;
const detachBottomRadius = { type: 'spring', stiffness: 440, damping: 36 } as const;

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

/** 方案 B 两段式柔和脱扣弹簧（贴顶平头 → 悬浮问 AI / 翻译 / 语音）：
 *  先让顶部凹形肩部迅速收平（0~75ms），随后顶圆角与 y 偏移以临界阻尼平滑下浮，杜绝抢跑断层与生硬弹跳。 */
export const ASK_DETACH_SPRING: Transition = {
  width: { type: 'spring', stiffness: 340, damping: 33 },
  height: { type: 'spring', stiffness: 360, damping: 34 },
  y: { type: 'spring', stiffness: 300, damping: 31, delay: 0.045 },
  scale: { type: 'spring', stiffness: 420, damping: 34 },
  borderTopLeftRadius: detachTopRadius,
  borderTopRightRadius: detachTopRadius,
  borderBottomLeftRadius: detachBottomRadius,
  borderBottomRightRadius: detachBottomRadius,
};

export const CLOSE_SPRING: Transition = {
  width: { type: 'spring', stiffness: 520, damping: 42 },
  height: { type: 'spring', stiffness: 540, damping: 44 },
  y: { type: 'spring', stiffness: 420, damping: 36 },
  scale: { type: 'spring', stiffness: 560, damping: 38 },
  borderTopLeftRadius: closeRadius,
  borderTopRightRadius: closeRadius,
  borderBottomLeftRadius: closeRadius,
  borderBottomRightRadius: closeRadius,
};

export const peekDelay = 80;
