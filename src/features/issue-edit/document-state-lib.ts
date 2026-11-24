/** React subscriptions project document feedback and independent text sections.
 * The account owner supplies the only Runtime; actions retain controller identity. */
import { useEffect, useState } from 'react';
import { selectExternalStore } from '@ultrabricks/state-lib';
import type { IssueDetail } from '@tickets/contracts';
import { useIssueUpdate } from './model';
import { createDocumentController } from './document-controller';
import { mergeVersioned } from '@/shared/lib/versioned';
import { ApiError, errorMessage } from '@/shared/api/client';
import type { ServerDocument } from '@/shared/lib/draft';
import { sessionStoragePort } from '@/shared/lib/state/storage';
import { useUiRuntime, useExternalValue } from '@/shared/lib/state';
function conflictFrom(failure: unknown): ServerDocument | undefined {
  if (!(failure instanceof ApiError)) return undefined;
  const current: unknown = failure.details?.current;
  if (
    current &&
    typeof current === 'object' &&
    'title' in current &&
    'description' in current &&
    'version' in current &&
    typeof current.title === 'string' &&
    typeof current.description === 'string' &&
    typeof current.version === 'number' &&
    Number.isSafeInteger(current.version) &&
    current.version > 0
  ) {
    return { title: current.title, description: current.description, version: current.version };
  }
  return undefined;
}
export function useInlineDocument(issue: IssueDetail, storageKey: string) {
  const { mutateAsync } = useIssueUpdate();
  const runtime = useUiRuntime();
  // The caller keys the editor by account/workspace/issue, so ownership changes
  // remount this initializer rather than mutating refs during React rendering.
  const [held] = useState(() => {
    const controller = createDocumentController({
      ...(runtime ? { runtime } : {}),
      initial: issue,
      storageKey,
      storage: sessionStoragePort(),
      conflictFrom,
      describeError: errorMessage,
      save: async (sent, latest) => {
        const result = await mutateAsync({
          issue: { ...latest, version: sent.version },
          patch: { title: sent.title, description: sent.description },
        });
        return mergeVersioned(latest, result);
      },
    });
    const feedback = selectExternalStore(
      controller,
      ({ draft, ...status }) => ({ ...status, version: draft.version }),
      (a, b) =>
        a.version === b.version &&
        a.dirty === b.dirty &&
        a.busy === b.busy &&
        a.error === b.error &&
        a.conflict === b.conflict &&
        a.storageError === b.storageError,
    );
    return {
      controller,
      feedback,
      text: {
        fields: {
          title: selectExternalStore(controller, (snapshot) => snapshot.draft.title),
          description: selectExternalStore(controller, (snapshot) => snapshot.draft.description),
        },
      },
      actions: {
        beginEdit: controller.beginEdit,
        endEdit: controller.endEdit,
        change: controller.change,
        commit: () => {
          void controller.commit();
        },
        flush: controller.flush,
        resolveConflict: () => {
          void controller.resolveConflict();
        },
        retry: () => {
          void controller.retry();
        },
        discard: controller.discard,
      },
    };
  });
  const { controller, feedback } = held;
  const snapshot = useExternalValue(feedback);
  useEffect(() => {
    controller.activate();
    return () => controller.deactivate();
  }, [controller]);
  useEffect(() => {
    controller.observe(issue);
  }, [controller, issue]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (controller.getSnapshot().dirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [controller]);
  return {
    ...snapshot,
    text: held.text,
    ...held.actions,
  };
}
