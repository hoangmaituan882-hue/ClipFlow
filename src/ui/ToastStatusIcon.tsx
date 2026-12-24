// 轻量状态图标（与 lucide-react CheckCircle2 / XCircle / Info 路径一致），
// 避免入口 chunk 与 Toast 窗口仅因 3 个 16px 图标预加载整个 lucide-icons 包。

export function ToastStatusIcon({
  kind,
  size = 16,
  strokeWidth = 1.75,
  className,
}: {
  kind: 'success' | 'error' | 'info';
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      {kind === 'success' && <path d="m9 12 2 2 4-4" />}
      {kind === 'error' && (
        <>
          <path d="m15 9-6 6" />
          <path d="m9 9 6 6" />
        </>
      )}
      {kind === 'info' && (
        <>
          <path d="M12 16v-4" />
          <path d="M12 8h.01" />
        </>
      )}
    </svg>
  );
}
