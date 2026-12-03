import { useEffect, useMemo, useRef } from 'react';
import Lightbox from 'yet-another-react-lightbox';
import Zoom from 'yet-another-react-lightbox/plugins/zoom';
import Captions from 'yet-another-react-lightbox/plugins/captions';
import Counter from 'yet-another-react-lightbox/plugins/counter';
import 'yet-another-react-lightbox/styles.css';
import 'yet-another-react-lightbox/plugins/captions.css';
import 'yet-another-react-lightbox/plugins/counter.css';
import type { GalleryImage } from './task-images';

/** Body-portalled YARL makes the rest of the page inert; keep Tab inside its visible controls. */
function ViewerFocusBoundary() {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const root = marker.current?.closest<HTMLElement>('.task-image-viewer');
    if (!root) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const controls = [
        ...root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((element) => !element.closest('[inert]') && element.getClientRects().length > 0);
      const first = controls[0],
        last = controls.at(-1);
      if (!first || !last) return;
      const at = controls.indexOf(root.ownerDocument.activeElement as HTMLElement);
      if (at < 0 || (event.shiftKey ? at === 0 : at === controls.length - 1)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    root.addEventListener('keydown', keydown);
    return () => root.removeEventListener('keydown', keydown);
  }, []);
  return <span ref={marker} hidden />;
}

/** Adapted from alex-mextner/bulka-the-dog Gallery.tsx at be9a54cbe5:
 * the same viewer, caption/counter/zoom controls, touch navigation and focus return.
 * Task evidence uses contain so a screenshot's edges stay visible.
 */
export default function TaskImageViewer({
  images,
  index,
  open,
  close,
  onClosing,
  onClosed,
  onView,
}: {
  images: GalleryImage[];
  index: number;
  open: boolean;
  close: () => void;
  onClosing: () => void;
  onClosed: () => void;
  onView: (index: number) => void;
}) {
  const slides = useMemo(
    () =>
      images.map((image) => ({
        src: image.src,
        alt: image.caption,
        description: image.caption,
      })),
    [images],
  );
  return (
    <Lightbox
      open={open}
      close={close}
      index={index}
      slides={slides}
      plugins={[Zoom, Captions, Counter]}
      className="task-image-viewer"
      controller={{ aria: true, closeOnBackdropClick: true, closeOnPullDown: true }}
      carousel={{ imageFit: 'contain', padding: 24, preload: 1 }}
      animation={{ fade: 240, swipe: 240, zoom: 240 }}
      zoom={{
        maxZoomPixelRatio: 3,
        scrollToZoom: true,
        doubleClickDelay: 300,
        doubleTapDelay: 300,
      }}
      captions={{ descriptionTextAlign: 'center', descriptionMaxLines: 4 }}
      counter={{ container: { className: 'task-image-counter' } }}
      styles={{ container: { backgroundColor: '#000' } }}
      render={{
        controls: () => <ViewerFocusBoundary />,
        ...(images.length < 2 ? { buttonPrev: () => null, buttonNext: () => null } : {}),
      }}
      on={{ exiting: onClosing, exited: onClosed, view: ({ index: viewed }) => onView(viewed) }}
    />
  );
}
