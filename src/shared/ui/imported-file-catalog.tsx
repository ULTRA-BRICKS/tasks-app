import { createContext, useContext, useMemo, type ReactNode } from 'react';

export type ImportedFile = {
  id: string;
  source_url: string;
  status: 'ready' | 'source_unavailable';
  source_status: number | null;
};
const Files = createContext<ReadonlyMap<string, ImportedFile>>(new Map());
export function ImportedFilesProvider({
  files,
  children,
}: {
  files: ImportedFile[];
  children: ReactNode;
}) {
  // The API orders completed imports oldest first. The last record wins, even when unavailable.
  const latest = useMemo(() => new Map(files.map((file) => [file.source_url, file])), [files]);
  return <Files.Provider value={latest}>{children}</Files.Provider>;
}
export const useImportedFileCatalog = () => useContext(Files);
export function fileHref(file: ImportedFile) {
  return /^[a-f0-9-]{36}$/.test(file.id)
    ? '/api/v1/imported-files/' + file.id + '/content'
    : undefined;
}
export function ImportedSourceLink({
  url,
  children,
  className,
}: {
  url: string;
  children: ReactNode;
  className?: string;
}) {
  const file = useImportedFileCatalog().get(url);
  if (file?.status === 'source_unavailable')
    return (
      <span className={className}>
        {children}
        <small>
          Source unavailable ({file.source_status}).{' '}
          <a href={url} target="_blank" rel="noopener noreferrer">
            Original reference
          </a>
        </small>
      </span>
    );
  return (
    <a
      className={className}
      href={file ? fileHref(file) : url}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  );
}
