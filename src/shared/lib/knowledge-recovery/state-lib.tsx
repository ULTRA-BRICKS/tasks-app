/** State recovery borrows the application Runtime; protocol/UI policy is common. */
import { useState } from 'react';
import { Runtime } from '@ultrabricks/state-lib';
import { useUiRuntime } from '../state';
import { RecoveryProvider } from './provider';
import type { ProviderProps } from './types';
export { useKnowledgeRecovery } from './provider';
export function KnowledgeRecoveryProvider(props: ProviderProps) {
  const borrowed = useUiRuntime();
  const [host] = useState(() => borrowed ?? new Runtime());
  return (
    <RecoveryProvider
      {...props}
      host={host}
      disposeHost={borrowed ? undefined : () => host.dispose()}
    />
  );
}
