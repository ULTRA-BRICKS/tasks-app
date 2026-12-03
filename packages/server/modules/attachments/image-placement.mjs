import { parseMarkdown } from '../../../generated/server-markdown.mjs';
import {
  attachmentImageId,
  isRasterImage,
  markdownImageOccurrences,
} from '../../../markdown/index.mjs';
import { AppError } from '../../core/errors.mjs';
import { importedIssueImages } from '../imported-history/image-files.mjs';

const imageIdentity = (image) => JSON.stringify([image.src, image.alt]);

function changedImages(images, previous) {
  const retained = new Map();
  for (const image of previous) {
    const identity = imageIdentity(image);
    retained.set(identity, (retained.get(identity) ?? 0) + 1);
  }
  return images.filter((image) => {
    const identity = imageIdentity(image);
    const count = retained.get(identity) ?? 0;
    if (!count) return true;
    retained.set(identity, count - 1);
    return false;
  });
}

function validateImageReference(image, { origin, ready, importedSources, issueId }) {
  const native = attachmentImageId(image.src, origin);
  if (native && isRasterImage(ready.get(native))) return;
  if (importedSources.has(image.src)) return;

  const reason =
    native && ready.has(native)
      ? 'This attachment is not a supported image.'
      : 'This image is not a ready attachment or an existing imported image of this task.';
  const creation = issueId ? '' : ' Create the task first, then upload its image.';
  throw new AppError(
    422,
    'IMAGE_PLACEMENT_REQUIRED',
    reason +
      creation +
      ' Upload the original file with task attach <task-id> <image-file> --caption "Readable description".' +
      ' For a document or web page, use an ordinary Markdown [description](url) link.',
  );
}

/**
 * Native authoring only. The caller has already authorized this issue and supplied
 * the configured application origin plus this exact field's previous stored body.
 * Import/synchronization paths retain their existing historical-data contract.
 * No file bytes, external URL or workspace catalog are requested here.
 */
export async function validateImagePlacement(tx, actor, { issueId, priorBody, body, origin }) {
  const images = markdownImageOccurrences(parseMarkdown(body ?? ''));
  if (!images.length) return;
  const previous = issueId ? markdownImageOccurrences(parseMarkdown(priorBody ?? '')) : [];
  const changed = changedImages(images, previous);
  if (!changed.length) return;

  const attachments = issueId
    ? await tx.all(
        "SELECT id,mime FROM attachments WHERE workspace_id=? AND issue_id=? AND status='ready'",
        [actor.workspace_id, issueId],
      )
    : [];
  const ready = new Map(attachments.map((file) => [file.id, file.mime]));
  const priorSources = new Set(previous.map((image) => image.src));
  const imported =
    issueId && changed.some((image) => priorSources.has(image.src))
      ? await importedIssueImages(tx, actor, { id: issueId, description: priorBody }, [])
      : [];
  const importedSources = new Set(imported.map((file) => file.source_url));

  for (const image of changed)
    validateImageReference(image, { origin, ready, importedSources, issueId });
}
