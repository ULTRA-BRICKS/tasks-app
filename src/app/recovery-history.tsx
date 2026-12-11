import { useEffect, useSyncExternalStore } from 'react';
import { useMe } from '@/entities/workspace';
import { draftPersistence } from '@/shared/lib/draft-persistence';
import { Button } from '@/shared/ui';

export function RecoveryHistoryNotice() {
  const { data: owner } = useMe();
  useSyncExternalStore(draftPersistence.subscribe, draftPersistence.getSnapshot);
  useEffect(() => {
    if (owner) draftPersistence.retryRecoveryHistory(owner);
  }, [owner]);
  if (!owner || !draftPersistence.hasPendingRecoveryHistory(owner)) return null;
  return (
    <aside className="recovery-history-notice" aria-label="Recovery history">
      <output>
        Could not confirm that your recovery history is saved. Keep this tab open and retry saving
        so an older draft does not reappear.
      </output>
      <Button variant="secondary" onClick={() => draftPersistence.retryRecoveryHistory(owner)}>
        Retry saving recovery history
      </Button>
    </aside>
  );
}
