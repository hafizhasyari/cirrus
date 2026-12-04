// The cache keeps a connection's last-known-good data for up to 24h, so
// "stale" alone can mean minutes or most of a day — the tooltip says which.
function formatAge(iso: string): string | null {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute ago';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

export function StaleBadge({ lastUpdated }: { lastUpdated?: string }) {
  const age = lastUpdated ? formatAge(lastUpdated) : null;
  const title = age
    ? `Couldn't refresh this provider just now — showing data from ${age}`
    : "Couldn't refresh this provider just now — showing the last known data";
  return (
    <span className="stale-badge" title={title}>
      Stale
    </span>
  );
}
