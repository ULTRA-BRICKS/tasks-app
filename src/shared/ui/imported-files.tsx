import { useMemo } from 'react';
import { useDisplayedImportedFileIds } from './task-images';
import { useImportedFileCatalog, fileHref } from './imported-file-catalog';
export {
  ImportedFilesProvider,
  ImportedSourceLink,
  type ImportedFile,
} from './imported-file-catalog';
export function ImportedFileLinks({ text }: { text: string }) {
  const latest = useImportedFileCatalog();
  const displayed = useDisplayedImportedFileIds();
  const references = useMemo(() => {
    // Stored Markdown of imported history links its private source files at the retired host.
    const urls = new Set(text.match(/https:\/\/uploads\.linear\.app\/[^\s)<>"\]]+/g) ?? []);
    return [...latest.values()].filter(
      (file) => urls.has(file.source_url) && !displayed.has(file.id),
    );
  }, [displayed, latest, text]);
  if (!references.length) return null;
  return (
    <section className="imported-file-links" aria-label="Imported source files">
      <p className="section-hint">
        Source files are retained privately. Original Markdown links remain unchanged.
      </p>
      {references.map((file, index) => (
        <div key={file.id}>
          {file.status === 'ready' ? (
            <a href={fileHref(file)} target="_blank" rel="noopener noreferrer">
              Download source file {index + 1}
            </a>
          ) : (
            <span>
              Source file {index + 1} was unavailable at its original source ({file.source_status}).{' '}
              <a href={file.source_url} target="_blank" rel="noopener noreferrer">
                Original reference
              </a>
            </span>
          )}
        </div>
      ))}
    </section>
  );
}
