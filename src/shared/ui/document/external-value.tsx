/** React leaf bridge for a cached ExternalStore projection. Each section owns its
 * subscription; reading a field never subscribes the enclosing document page. */
import type { ReactNode } from 'react';
import { useExternalValue } from '../../lib/state';
import type { ExternalStore } from '@ultrabricks/state-lib';

export function ExternalValue<T>({
  store,
  children,
}: {
  store: ExternalStore<T>;
  children: (value: T) => ReactNode;
}) {
  const value = useExternalValue(store);
  return children(value);
}
