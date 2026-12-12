/** Pauses before the tries after a failed first delivery; past the last one the start-up delivery takes the handoff. */
const retryPausesMs = [5_000, 30_000, 120_000];

/**
 * Delivers a cross-database handoff that SQLite recorded (an operation id the PostgreSQL side applies once). When the
 * delivery in the request fails, it is tried again a few times in the background and then left to the next start, which
 * delivers every recorded handoff; the caller still sees the first failure.
 */
export async function deliverHandoff(label: string, deliver: () => Promise<void>, pauses: readonly number[] = retryPausesMs): Promise<void> {
  try { await deliver(); }
  catch (error) {
    retry(label, deliver, pauses, 0);
    throw error;
  }
}

function retry(label: string, deliver: () => Promise<void>, pauses: readonly number[], index: number): void {
  if (index >= pauses.length) return;
  const timer = setTimeout(() => {
    deliver().catch(error => {
      if (index + 1 < pauses.length) retry(label, deliver, pauses, index + 1);
      else console.error(`[handoff] ${label} still undelivered after ${pauses.length + 1} tries; the next start delivers it:`, error);
    });
  }, pauses[index]);
  timer.unref?.();
}
