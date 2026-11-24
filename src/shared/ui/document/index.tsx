/** Shared document markup; external sections subscribe at the field boundary.
 * Snapshot consumers retain the same editor, keyboard and Markdown behavior. */
import { ImportedFileLinks } from '../imported-files';
import { lazy, Suspense } from 'react';
import { ExternalValue } from './external-value';
import type { ExternalStore } from '@ultrabricks/state-lib';
import { InlineTitle } from './title';
const RichDescription = lazy(() => import('./rich-description'));
export function DocumentText({
  title = '',
  description = '',
  fields,
  onChange,
  onCommit,
  onEditStart,
  onEditEnd,
  readOnly,
  titlePlaceholder,
  titleMaxLength,
  descriptionMaxLength,
}: (
  | { title: string; description: string; fields?: undefined }
  | {
      title?: undefined;
      description?: undefined;
      fields: { title: ExternalStore<string>; description: ExternalStore<string> };
    }
) & {
  onChange: (field: 'title' | 'description', value: string) => void;
  onCommit?: () => void;
  onEditStart?: () => void;
  onEditEnd?: () => void;
  readOnly?: boolean;
  titlePlaceholder?: string;
  titleMaxLength?: number;
  descriptionMaxLength?: number;
}) {
  function renderTitle(value: string) {
    return (
      <InlineTitle
        value={value}
        onChange={(v) => onChange('title', v)}
        onCommit={onCommit}
        onEditStart={onEditStart}
        onEditEnd={onEditEnd}
        readOnly={readOnly}
        placeholder={titlePlaceholder}
        maxLength={titleMaxLength}
      />
    );
  }
  function renderDescription(value: string) {
    return (
      <>
        <Suspense
          fallback={
            <output className="document-description" aria-busy="true">
              Loading description editor…
            </output>
          }
        >
          <RichDescription
            maxLength={descriptionMaxLength}
            value={value}
            onChange={(v) => onChange('description', v)}
            onCommit={onCommit}
            onEditStart={onEditStart}
            onEditEnd={onEditEnd}
            readOnly={readOnly}
          />
        </Suspense>
        <ImportedFileLinks text={value} />
      </>
    );
  }
  return (
    <div className="document-text">
      {fields ? (
        <ExternalValue store={fields.title}>{renderTitle}</ExternalValue>
      ) : (
        renderTitle(title)
      )}
      {fields ? (
        <ExternalValue store={fields.description}>{renderDescription}</ExternalValue>
      ) : (
        renderDescription(description)
      )}
    </div>
  );
}
export { InlineTitle } from './title';
