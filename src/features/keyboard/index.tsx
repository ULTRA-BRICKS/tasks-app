import { useEffect, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useMe } from '@/entities/workspace';
import { Modal } from '@/shared/ui';
import { shortcutGuard, navigationChords } from '@/shared/lib/shortcuts';
function handleListKey(e: KeyboardEvent, key: string) {
  if (!['j', 'k', 'arrowdown', 'arrowup', 'x'].includes(key)) return;
  const rows = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.issue-list .issue-open'),
  ).filter((row) => row.getClientRects().length);
  const active = document.activeElement
    ?.closest('.issue-row')
    ?.querySelector<HTMLButtonElement>('.issue-open');
  const index = active ? rows.indexOf(active) : -1;
  if (rows.length && ['j', 'k', 'arrowdown', 'arrowup'].includes(key)) {
    e.preventDefault();
    const forward = key === 'j' || key === 'arrowdown';
    const next =
      index < 0
        ? forward
          ? 0
          : rows.length - 1
        : Math.min(rows.length - 1, Math.max(0, index + (forward ? 1 : -1)));
    rows[next].focus();
    rows[next].scrollIntoView({ block: 'nearest' });
    return;
  }
  if (key === 'x' && active) {
    e.preventDefault();
    active.closest('.issue-row')?.querySelector<HTMLInputElement>('input[type=checkbox]')?.click();
  }
}
// Deliberate exception: command search works inside editors; ordinary keys do not.
// Covered by the editor-command-menu browser regression.
function searchShortcut(e: KeyboardEvent, onSearch: () => void) {
  if (
    e.defaultPrevented ||
    e.isComposing ||
    document.querySelector('dialog[open],[role="dialog"],[role="menu"],[role="listbox"]')
  )
    return;
  e.preventDefault();
  e.stopPropagation();
  onSearch();
}
export function WorkspaceKeyboard({ onSearch }: { onSearch: () => void }) {
  const { data: me } = useMe(),
    navigate = useNavigate(),
    location = useLocation();
  const [help, setHelp] = useState(false);
  // A pending "g" chord belongs to the URL it was typed on. It is compared with the live browser
  // URL, which changes before React commits a route, so a "g" typed right after a navigation
  // survives the commit instead of being wiped by an effect that runs after it.
  const chord = useRef({ until: 0, at: '' });
  // Leaving the chord's URL cancels it, so a round trip back to that URL cannot revive it. A chord
  // typed on the destination already carries the destination URL and is kept.
  useEffect(() => {
    if (chord.current.at !== window.location.pathname + window.location.search)
      chord.current.until = 0;
  }, [location.pathname, location.search]);
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && key === 'k') {
        searchShortcut(e, onSearch);
        return;
      }
      if (shortcutGuard(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const here = window.location.pathname + window.location.search;
      if (chord.current.until > Date.now() && chord.current.at === here && navigationChords[key]) {
        e.preventDefault();
        chord.current.until = 0;
        void navigate(navigationChords[key]);
        return;
      }
      chord.current.until = 0;
      if (key === 'g') {
        chord.current = { until: Date.now() + 1000, at: here };
        return;
      }
      if ((key === 'c' || key === 'v') && !e.repeat && me?.role !== 'viewer') {
        e.preventDefault();
        void navigate('/tasks/new', { state: { from: location.pathname + location.search } });
        return;
      }
      if (e.key === '?') {
        e.preventDefault();
        setHelp(true);
        return;
      }
      if (e.key === 'Escape' && location.pathname.startsWith('/tasks/')) {
        e.preventDefault();
        void navigate(location.state?.from ?? '/tasks');
        return;
      }
      handleListKey(e, key);
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [me?.role, navigate, location, onSearch]);
  return (
    <Modal open={help} onOpenChange={setHelp} title="Keyboard shortcuts">
      <dl className="shortcut-reference">
        <dt>J / K or ↓ / ↑</dt>
        <dd>Move through visible tasks</dd>
        <dt>Enter</dt>
        <dd>Open the focused task</dd>
        <dt>Space</dt>
        <dd>Peek into the focused task</dd>
        <dt>Shift F10</dt>
        <dd>Actions for the focused item</dd>
        <dt>X</dt>
        <dd>Select the focused task</dd>
        <dt>C / V</dt>
        <dd>New task page</dd>
        <dt>⌘ / Ctrl K</dt>
        <dd>Command menu</dd>
        <dt>G then I / M / P / C</dt>
        <dd>Tasks / My tasks / Projects / Cycles</dd>
        <dt>Escape</dt>
        <dd>Cancel the active edit or return to the list</dd>
        <dt>?</dt>
        <dd>This help</dd>
      </dl>
    </Modal>
  );
}
