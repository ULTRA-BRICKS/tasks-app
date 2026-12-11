import { useCallback, useLayoutEffect, useRef } from 'react';
export function InlineTitle({
  value,
  onChange,
  onCommit,
  onEditStart,
  onEditEnd,
  readOnly = false,
  placeholder = 'Task title',
  maxLength = 300,
}: {
  value: string;
  onChange: (value: string) => void;
  onCommit?: () => void;
  onEditStart?: () => void;
  onEditEnd?: () => void;
  readOnly?: boolean;
  placeholder?: string;
  maxLength?: number;
}) {
  const input = useRef<HTMLTextAreaElement>(null),
    original = useRef(value),
    canceled = useRef(false);
  const resize = useCallback(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, []);
  useLayoutEffect(() => {
    resize();
  }, [resize, value]);
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    let previousWidth = -1,
      frame = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === previousWidth) return;
      previousWidth = entry.contentRect.width;
      // Resizing inside the callback changes the observed box again during delivery, which
      // browsers report as a ResizeObserver loop error (e.g. when a scrollbar appears).
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(resize);
    });
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [resize]);
  return (
    <textarea
      ref={input}
      className="document-title"
      aria-label="Title"
      rows={1}
      placeholder={placeholder}
      value={value}
      readOnly={readOnly}
      maxLength={maxLength}
      onFocus={() => {
        if (readOnly) return;
        onEditStart?.();
        original.current = value;
        canceled.current = false;
      }}
      onChange={(e) => {
        if (!readOnly) onChange(e.target.value.replace(/[\r\n]+/g, ' '));
      }}
      onBlur={() => {
        if (!readOnly && !canceled.current) onCommit?.();
        onEditEnd?.();
        canceled.current = false;
      }}
      onKeyDown={(e) => {
        if (readOnly || e.nativeEvent.isComposing) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          e.currentTarget.blur();
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          canceled.current = true;
          onChange(original.current);
          e.currentTarget.blur();
        }
      }}
    />
  );
}
