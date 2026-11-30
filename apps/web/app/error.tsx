"use client";

// App-level error boundary. The main way to land here is the backend being
// unreachable (lib/api.ts throws ApiUnavailableError) — say that plainly
// instead of letting an outage masquerade as an empty radar or a 404 dossier.

export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="empty-state">
      <p className="empty-title">On Record&apos;s backend is down</p>
      <p className="empty-body">
        The server that holds On Record&apos;s data isn&apos;t answering, so this
        page can&apos;t load right now. The problem is on the site&apos;s end, not
        yours, and no data is lost. Check back in a few minutes.
      </p>
      <p className="empty-body">
        <button type="button" onClick={() => reset()}>
          Try again
        </button>
      </p>
    </div>
  );
}
