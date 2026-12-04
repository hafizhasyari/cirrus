import { useEffect, useState } from 'react';

type ToastData = { message: string; variant?: 'success' | 'error' } | null;

export function Toast({ toast }: { toast: ToastData }) {
  // `content` outlives `toast` by the 200ms exit animation, so a cleared
  // toast slides out instead of vanishing. Both state updates below follow
  // React's "storing information from previous renders" pattern — adjusted
  // during render when the prop changes, not in an effect.
  const [content, setContent] = useState<{ message: string; variant: 'success' | 'error' } | null>(null);
  const [exiting, setExiting] = useState(false);
  const [prevToast, setPrevToast] = useState<ToastData>(null);
  if (toast !== prevToast) {
    setPrevToast(toast);
    if (toast) {
      setContent({ message: toast.message, variant: toast.variant ?? 'success' });
      setExiting(false);
    } else if (content) {
      setExiting(true);
    }
  }

  // Unmounts once the exit animation has played.
  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(() => {
      setContent(null);
      setExiting(false);
    }, 200);
    return () => clearTimeout(timer);
  }, [exiting]);

  if (!content) return null;
  const phase = exiting ? 'exiting' : 'entering';

  const isError = content.variant === 'error';

  return (
    <div
      className={`toast toast-${phase}`}
      role={isError ? 'alert' : 'status'}
      style={isError ? { borderColor: '#ef4444' } : undefined}
    >
      {isError ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="2.5">
          <circle cx="12" cy="12" r="10" opacity="0.25" />
          <path d="M12 8v5" strokeLinecap="round" />
          <circle cx="12" cy="16" r="0.5" fill="#ef4444" stroke="none" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#10b981" strokeWidth="2.5">
          <circle cx="12" cy="12" r="10" opacity="0.25" />
          <path d="M8 12l3 3 5-6" />
        </svg>
      )}
      {content.message}
    </div>
  );
}
