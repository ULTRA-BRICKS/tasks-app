import type { ReactNode } from 'react';
export type Owner = { id: string; workspace_id: string };
export type Choice = { key: string; title: string; body: string; id: string; restore(): void };
export interface Recovery {
  getItem(this: void, key: string): string | null;
  setItem(this: void, key: string, value: string): void;
  removeItem(this: void, key: string): void;
  capture(this: void, key: string): { acknowledge(): void; release(): void } | null;
  subscribe(this: void, notify: () => void): () => void;
  getSnapshot(this: void): number;
  choices(this: void, key: string): readonly Choice[];
  warnings(this: void): readonly string[];
  retry(this: void, key: string): void;
}
export type ProviderProps = { owner: Owner; children: ReactNode };
