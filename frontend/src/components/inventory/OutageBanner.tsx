import type { VmFetchError } from '../../types';

const PROVIDER_NAMES: Record<string, string> = {
  aws: 'AWS',
  gcp: 'Google Cloud',
  alibaba: 'Alibaba Cloud',
  oci: 'Oracle Cloud',
  biznet: 'Biznet Gio Cloud',
};

// A specific cause is only claimed when every failing provider agrees on
// it; a mix of codes (or UPSTREAM_ERROR / anything unrecognized) gets the
// honest generic "couldn't be refreshed" rather than a guessed cause like
// "not responding". Credential/permission problems say who can fix them —
// a Viewer can't open Connections.
function describe(errors: VmFetchError[], plural: boolean, isAdmin: boolean): { reason: string; action?: string } {
  const isAre = plural ? 'are' : 'is';
  const codes = new Set(errors.map((e) => e.code));
  const code = codes.size === 1 ? [...codes][0] : null;
  const fixer = isAdmin ? 'Update them in Connections.' : 'An Admin needs to update them.';
  switch (code) {
    case 'TIMEOUT':
      return { reason: `${isAre} taking too long to respond` };
    case 'RATE_LIMITED':
      return { reason: `${isAre} rate-limiting Cirrus right now` };
    case 'AUTH_FAILED':
      return { reason: 'rejected the stored credentials', action: fixer };
    case 'PERMISSION_DENIED':
      return {
        reason: `accepted the credentials but ${isAre} missing a required permission`,
        action: isAdmin ? 'The IAM policy needs updating.' : 'An Admin needs to update the IAM policy.',
      };
    default:
      return { reason: "couldn't be refreshed" };
  }
}

export function OutageBanner({
  errors,
  anyLive,
  isAdmin,
  onDismiss,
}: {
  errors: VmFetchError[];
  /** Whether at least one other provider returned fresh data — only then is
   * "other providers are live" true. */
  anyLive: boolean;
  isAdmin: boolean;
  onDismiss: () => void;
}) {
  const providerNames = [...new Set(errors.map((e) => PROVIDER_NAMES[e.provider] ?? e.provider))];
  const plural = providerNames.length > 1;
  const label = plural ? `${providerNames.length} providers` : providerNames[0];
  const { reason, action } = describe(errors, plural, isAdmin);

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        background: 'var(--warning-bg)',
        border: '1px solid var(--warning-border)',
        borderRadius: 12,
        padding: '12px 16px',
        flexShrink: 0,
      }}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" strokeWidth="2" style={{ flexShrink: 0 }}>
        <path d="M12 3l10 18H2z" />
        <path d="M12 10v4" />
        <circle cx="12" cy="17.5" r="0.6" fill="#f59e0b" />
      </svg>
      <div style={{ flex: 1, fontSize: 12.5, color: 'var(--text-secondary)' }}>
        <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{label} {reason}.</span>
        {action ? ` ${action}` : ''} Showing cached data where available.{anyLive ? ' Other providers are live.' : ''}
      </div>
      <div style={{ fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer' }} onClick={onDismiss}>Dismiss</div>
    </div>
  );
}
