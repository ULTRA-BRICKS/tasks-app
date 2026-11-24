/** Native rendering/mutation ownership with the same recovery protocol and UI policy. */
import { useState } from 'react';
import { createNativeRevisionHost } from './native-host';
import { RecoveryProvider } from './provider';
import type { ProviderProps } from './types';
export { useKnowledgeRecovery } from './provider';
export function KnowledgeRecoveryProvider(props: ProviderProps) {
  const [host] = useState(createNativeRevisionHost);
  return <RecoveryProvider {...props} host={host} disposeHost={() => host.dispose()} />;
}
