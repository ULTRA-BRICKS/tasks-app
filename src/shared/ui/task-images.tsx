import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Maximize2 } from 'lucide-react';
import type { Attachment, IssueImportedImage } from '@tickets/contracts';
import {
  attachmentImageId,
  descriptionImageOccurrences,
  descriptiveImageCaption,
  imageCaption,
  isRasterImage,
  type ImageOccurrence,
} from '../lib/description-images';
import { reusedProofImages } from '../lib/proof-image-reuse';
import { ImportedSourceLink } from './imported-file-catalog';
import './task-images.css';

export interface TaskImageAsset {
  id: string;
  attachmentId?: string;
  importedFileId?: string;
  src: string;
  download: string;
}
interface ImageAssets {
  resolve: (source: string) => TaskImageAsset | undefined;
}
const emptyAssets: ImageAssets = { resolve: () => undefined };
const Assets = createContext<ImageAssets>(emptyAssets);
const uuid = /^[a-f0-9-]{36}$/;
const noImportedImages: IssueImportedImage[] = [];
type AttachmentReport = (ids: string[]) => void;
type SurfaceReport = (surface: string, ids: string[]) => void;
const DisplayedAttachments = createContext<SurfaceReport>(() => {});
const sameIds = (before: readonly string[], after: readonly string[]) =>
  before.length === after.length && before.every((id, index) => id === after[index]);

function useAttachmentReport(callback: AttachmentReport | undefined, ids: string[]) {
  const reported = useRef<{ callback: typeof callback; ids: string[] } | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = reported.current;
    if (previous && previous.callback === callback && sameIds(previous.ids, ids)) return;
    reported.current = { callback, ids };
    callback?.(ids);
  }, [callback, ids]);
  useLayoutEffect(() => () => callback?.([]), [callback]);
}

/** Only the current task's authorized, ready files may load automatically. */
export function TaskImageAssetsProvider({
  issueId,
  attachments,
  importedImages = noImportedImages,
  origin,
  onDisplayedAttachments,
  children,
}: {
  issueId: string;
  attachments: Attachment[];
  importedImages?: IssueImportedImage[];
  origin?: string;
  onDisplayedAttachments?: AttachmentReport;
  children: ReactNode;
}) {
  const [surfaces, setSurfaces] = useState<ReadonlyMap<string, string[]>>(() => new Map());
  const reportSurface = useCallback<SurfaceReport>((surface, ids) => {
    setSurfaces((current) => {
      const previous = current.get(surface);
      if ((!previous && !ids.length) || (previous && sameIds(previous, ids))) return current;
      const next = new Map(current);
      if (ids.length) next.set(surface, ids);
      else next.delete(surface);
      return next;
    });
  }, []);
  const displayedIds = useMemo(
    () => [...new Set([...surfaces.values()].flat())].sort(),
    [surfaces],
  );
  useAttachmentReport(onDisplayedAttachments, displayedIds);
  const appOrigin = origin ?? (typeof window === 'undefined' ? '' : window.location.origin);
  const value = useMemo<ImageAssets>(() => {
    const native = new Map(
      attachments.filter((file) => isRasterImage(file.mime)).map((file) => [file.id, file]),
    );
    const imported = new Map(
      importedImages
        .filter((file) => isRasterImage(file.mime))
        .map((file) => [file.source_url, file]),
    );
    return {
      resolve(source) {
        const id = attachmentImageId(source, appOrigin);
        if (id && native.has(id)) {
          const src = '/api/v1/attachments/' + id + '/content';
          return { id: 'attachment:' + id, attachmentId: id, src, download: src };
        }
        const file = imported.get(source);
        if (file && uuid.test(file.id) && uuid.test(issueId))
          return {
            id: 'imported:' + file.id,
            importedFileId: file.id,
            src: '/api/v1/issues/' + issueId + '/imported-files/' + file.id + '/image',
            download: '/api/v1/imported-files/' + file.id + '/content',
          };
      },
    };
  }, [appOrigin, attachments, importedImages, issueId]);
  return (
    <Assets.Provider value={value}>
      <DisplayedAttachments.Provider value={reportSurface}>
        {children}
      </DisplayedAttachments.Provider>
    </Assets.Provider>
  );
}
export interface GalleryImage extends TaskImageAsset {
  slideId: string;
  caption: string;
  criterionProof?: boolean;
  descriptive?: boolean;
}
interface GalleryContext {
  images: GalleryImage[];
  imageBySlideId: ReadonlyMap<string, GalleryImage>;
  reusedProofs: ReadonlyMap<string, string>;
  displayedImages: GalleryImage[];
  setDocumentImages: (images: ImageOccurrence[]) => void;
  registerImage: (slideId: string) => () => void;
  reportImageFailure: (slideId: string, failed: boolean) => void;
  open: (slideId: string, trigger: RefObject<HTMLButtonElement | null>) => void;
}
const Gallery = createContext<GalleryContext>({
  images: [],
  imageBySlideId: new Map(),
  reusedProofs: new Map(),
  displayedImages: [],
  setDocumentImages: () => {},
  registerImage: () => () => {},
  reportImageFailure: () => {},
  open: () => {},
});
const LargeImageViewer = lazy(() => import('./task-image-viewer'));
export const useDocumentImageGallery = () => useContext(Gallery).setDocumentImages;

/** One ordered viewer for the occurrences the selected renderer actually displays. */
export function TaskImageGallery({
  text,
  renderer = 'markdown',
  onDisplayedAttachments,
  children,
}: {
  text: string;
  renderer?: 'markdown' | 'editor';
  onDisplayedAttachments?: (ids: string[]) => void;
  children: ReactNode;
}) {
  const assets = useContext(Assets);
  const [documentImages, setDocumentImages] = useState<ImageOccurrence[]>([]);
  const [mountedImages, setMountedImages] = useState<ReadonlySet<string>>(() => new Set());
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const registerImage = useCallback((slideId: string) => {
    setMountedImages((current) =>
      current.has(slideId) ? current : new Set([...current, slideId]),
    );
    return () => {
      setMountedImages((current) => {
        if (!current.has(slideId)) return current;
        const next = new Set(current);
        next.delete(slideId);
        return next;
      });
      setActiveId((current) => (current === slideId ? null : current));
    };
  }, []);
  const reportImageFailure = useCallback((slideId: string, failed: boolean) => {
    setFailedImages((current) => {
      if (current.has(slideId) === failed) return current;
      const next = new Set(current);
      if (failed) next.add(slideId);
      else next.delete(slideId);
      return next;
    });
  }, []);
  const candidates = useMemo(() => {
    const sources = renderer === 'editor' ? documentImages : descriptionImageOccurrences(text);
    const ordered: (Omit<GalleryImage, 'caption'> & { alt: string })[] = [];
    for (const { key, src, alt, criterionProof } of sources) {
      const asset = assets.resolve(src);
      if (asset)
        ordered.push({
          ...asset,
          slideId: key,
          alt,
          criterionProof,
          descriptive: descriptiveImageCaption(alt) !== undefined,
        });
    }
    return ordered;
  }, [assets, documentImages, renderer, text]);
  const reusedProofs = useMemo(
    () =>
      new Map(
        [...reusedProofImages(candidates, mountedImages, failedImages)].map(([id, image]) => [
          id,
          image.slideId,
        ]),
      ),
    [candidates, mountedImages, failedImages],
  );
  const images = useMemo(() => {
    let visibleIndex = 0;
    return candidates.map(({ alt, ...image }, sourceIndex) => ({
      ...image,
      caption: imageCaption(
        alt,
        mountedImages.has(image.slideId) && !reusedProofs.has(image.slideId)
          ? visibleIndex++
          : sourceIndex,
      ),
    }));
  }, [candidates, mountedImages, reusedProofs]);
  const imageBySlideId = useMemo(
    () => new Map(images.map((image) => [image.slideId, image])),
    [images],
  );
  // Source syntax defines stable identity and order, but never proves a thumbnail was rendered.
  // Mount/cleanup reports exclude preserved editor blocks and unused Markdown footnotes.
  const displayedImages = useMemo(
    () =>
      images.filter(
        (image) => mountedImages.has(image.slideId) && !reusedProofs.has(image.slideId),
      ),
    [images, mountedImages, reusedProofs],
  );
  const displayedIds = useMemo(
    () =>
      [
        ...new Set(
          displayedImages.flatMap((image) => (image.attachmentId ? [image.attachmentId] : [])),
        ),
      ].sort(),
    [displayedImages],
  );
  useAttachmentReport(onDisplayedAttachments, displayedIds);
  const surface = useId();
  const reportSurface = useContext(DisplayedAttachments);
  useLayoutEffect(
    () => reportSurface(surface, displayedIds),
    [displayedIds, reportSurface, surface],
  );
  useLayoutEffect(() => () => reportSurface(surface, []), [reportSurface, surface]);

  const trigger = useRef<RefObject<HTMLButtonElement | null> | null>(null);
  const open = useCallback((id: string, element: RefObject<HTMLButtonElement | null>) => {
    trigger.current = element;
    setActiveId(id);
    setViewerOpen(true);
  }, []);
  const close = useCallback(() => setViewerOpen(false), []);
  const restoreFocus = useCallback(() => {
    const element = trigger.current?.current;
    if (element?.isConnected) element.focus({ preventScroll: true });
  }, []);
  const finishClosing = useCallback(() => setActiveId(null), []);
  const onView = useCallback(
    (index: number) => {
      const image = displayedImages[index];
      if (image)
        setActiveId((current) =>
          current && reusedProofs.get(current) === image.slideId ? current : image.slideId,
        );
    },
    [displayedImages, reusedProofs],
  );
  const value = useMemo(
    () => ({
      images,
      imageBySlideId,
      reusedProofs,
      displayedImages,
      open,
      setDocumentImages,
      registerImage,
      reportImageFailure,
    }),
    [
      images,
      imageBySlideId,
      reusedProofs,
      displayedImages,
      open,
      registerImage,
      reportImageFailure,
    ],
  );
  const shownActiveId = activeId ? (reusedProofs.get(activeId) ?? activeId) : null;
  const index = displayedImages.findIndex((image) => image.slideId === shownActiveId);
  return (
    <Gallery.Provider value={value}>
      <div className="task-image-document" data-popup-open={activeId ? '' : undefined}>
        {children}
      </div>
      {index >= 0 && (
        <Suspense fallback={<output>Opening image…</output>}>
          <LargeImageViewer
            images={displayedImages}
            index={index}
            open={viewerOpen}
            close={close}
            onClosing={restoreFocus}
            onClosed={finishClosing}
            onView={onView}
          />
        </Suspense>
      )}
    </Gallery.Provider>
  );
}
export function useDisplayedImportedFileIds() {
  const { displayedImages } = useContext(Gallery);
  return useMemo(
    () =>
      new Set(
        displayedImages.flatMap((image) => (image.importedFileId ? [image.importedFileId] : [])),
      ),
    [displayedImages],
  );
}
/** Safe image presentation shared by rendered Markdown and the editable description. */
function TaskImageReference({
  src,
  download,
  caption,
}: {
  src: string;
  download?: string;
  caption: string;
}) {
  return /^https?:\/\//i.test(src) || /^\/api\/v1\//.test(src) ? (
    <ImportedSourceLink className="external-image-link" url={download ?? src}>
      {/^(Image \d+)$/.test(caption) ? 'Open reference' : caption}
    </ImportedSourceLink>
  ) : (
    <span className="external-image-link">{caption}</span>
  );
}

export function TaskImage({
  src,
  alt = '',
  imageKey,
}: {
  src: string;
  alt?: string;
  imageKey: string | (() => string);
}) {
  const assets = useContext(Assets),
    gallery = useContext(Gallery);
  const asset = assets.resolve(src);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const key = typeof imageKey === 'function' ? imageKey() : imageKey;
  const candidate = gallery.imageBySlideId.get(key);
  const item = asset && candidate?.id === asset.id ? candidate : undefined;
  const reusedId = item ? gallery.reusedProofs.get(item.slideId) : undefined;
  const reusedProof = reusedId ? gallery.imageBySlideId.get(reusedId) : undefined;
  const caption = item?.caption ?? imageCaption(alt, 0);
  const canRegister = Boolean(asset && item),
    failed = failedSource === asset?.src,
    registerImage = gallery.registerImage,
    reportImageFailure = gallery.reportImageFailure;
  useLayoutEffect(
    () => (canRegister ? registerImage(key) : undefined),
    [canRegister, key, registerImage],
  );
  useLayoutEffect(() => {
    if (!canRegister) return;
    reportImageFailure(key, failed);
    return () => reportImageFailure(key, false);
  }, [canRegister, failed, key, reportImageFailure]);
  if (!asset || !item)
    return <TaskImageReference src={src} download={asset?.download} caption={caption} />;
  if (!reusedProof && failedSource === asset.src)
    return (
      <span className="task-image-unavailable">
        <span>{caption} — preview unavailable.</span>{' '}
        <a href={asset.download} target="_blank" rel="noopener noreferrer">
          Open file
        </a>
      </span>
    );
  return (
    <TaskImageControl
      asset={asset}
      caption={caption}
      reusedProof={reusedProof}
      button={button}
      onOpen={() => gallery.open(item.slideId, button)}
      onError={() => setFailedSource(asset.src)}
    />
  );
}

function TaskImageControl({
  asset,
  caption,
  reusedProof,
  button,
  onOpen,
  onError,
}: {
  asset: TaskImageAsset;
  caption: string;
  reusedProof: GalleryImage | undefined;
  button: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
  onError: () => void;
}) {
  return (
    <span
      className={reusedProof ? undefined : 'task-image-card'}
      data-image-id={reusedProof ? undefined : asset.id}
    >
      <button
        type="button"
        className={reusedProof ? 'task-image-proof' : 'task-image-thumbnail'}
        ref={button}
        aria-label={
          reusedProof ? 'Open proof image: ' + reusedProof.caption : 'Open image: ' + caption
        }
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onOpen();
        }}
      >
        {reusedProof ? (
          <>
            <Maximize2 size={14} aria-hidden />
            {reusedProof.caption}
          </>
        ) : (
          <>
            <img
              src={asset.src}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              draggable={false}
              onError={onError}
            />
            <span className="task-image-enlarge" aria-hidden="true">
              <Maximize2 size={16} />
            </span>
          </>
        )}
      </button>
      {!reusedProof && <span className="task-image-caption">{caption}</span>}
    </span>
  );
}
