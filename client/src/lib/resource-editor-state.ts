import type { Resource, ResourceKind } from '../types';
import type { Requester } from './api';
import { designConfig, initialDesign } from './builder';
import { freshConfig } from './resourceSchemas';

export interface ResourceEditorState {
  items: Resource[] | null;
  selected: Resource | null;
  editing: boolean;
  title: string;
  config: Record<string, unknown>;
  busy: boolean;
  error: string;
  message: string;
  conflict: boolean;
  initialLoaded: boolean;
  editorTouched: boolean;
  editorRevision: number;
}
export function initialResourceEditorState(): ResourceEditorState {
  return { items: null, selected: null, editing: false, title: '', config: {}, busy: false, error: '', message: '', conflict: false, initialLoaded: false, editorTouched: false, editorRevision: 0 };
}
function openEditor(state: ResourceEditorState, kind: ResourceKind, item: Resource | null): ResourceEditorState {
  return { ...state, selected: item, title: item?.title ?? '',
    config: item ? structuredClone(item.config) : kind === 'checkout-design' ? designConfig(initialDesign()) : freshConfig(kind),
    editing: true, editorTouched: true, editorRevision: state.editorRevision + 1, error: '', message: '', conflict: false };
}
type Action =
  | { type: 'loaded'; items: Resource[]; kind: ResourceKind; initial?: boolean }
  | { type: 'open'; kind: ResourceKind; item: Resource | null }
  | { type: 'close' }
  | { type: 'title'; title: string }
  | { type: 'config'; config: Record<string, unknown> }
  | { type: 'start' }
  | { type: 'finish' }
  | { type: 'error'; error: string; conflict?: boolean }
  | { type: 'message'; message: string }
  | { type: 'saved'; item: Resource; revision: number }
  | { type: 'reloaded'; items: Resource[]; kind: ResourceKind; revision: number; id: string | undefined }
  | { type: 'removed'; id: string };
export function resourceEditorReducer(state: ResourceEditorState, action: Action): ResourceEditorState {
  switch (action.type) {
    case 'loaded': {
      const next = { ...state, items: action.items, initialLoaded: state.initialLoaded || !!action.initial };
      return action.initial && !state.initialLoaded && !state.editorTouched && action.items.length === 0
        ? openEditor(next, action.kind, null) : next;
    }
    case 'open': return openEditor(state, action.kind, action.item);
    case 'close': return { ...state, editing: false, selected: null, title: '', config: {}, conflict: false, editorTouched: true, editorRevision: state.editorRevision + 1 };
    case 'title': return { ...state, title: action.title };
    case 'config': return { ...state, config: action.config };
    case 'start': return { ...state, busy: true, error: '', message: '' };
    case 'finish': return { ...state, busy: false };
    case 'error': return { ...state, error: action.error, conflict: action.conflict ?? state.conflict };
    case 'message': return { ...state, message: action.message };
    case 'saved': return state.editorRevision === action.revision && state.editing
      ? { ...state, selected: action.item, title: action.item.title, config: structuredClone(action.item.config) } : state;
    case 'reloaded': {
      if (state.editorRevision !== action.revision || !state.editing) return state;
      const latest = action.items.find(item => item.id === action.id);
      return latest ? openEditor(state, action.kind, latest) : resourceEditorReducer(state, { type: 'close' });
    }
    case 'removed': return state.selected?.id === action.id ? resourceEditorReducer(state, { type: 'close' }) : state;
  }
}

export async function loadResourceItems(api: Requester, path: string, kind: ResourceKind, isCurrent: () => boolean): Promise<Resource[] | null> {
  if (!isCurrent()) return null;
  const response = await api<{ items: Resource[] }>(path);
  if (!isCurrent()) return null;
  if (!response || !Array.isArray(response.items) || response.items.some(item => !item || typeof item.id !== 'string' || !item.id
    || item.kind !== kind || typeof item.title !== 'string' || !Number.isSafeInteger(item.version) || item.version < 1
    || !['draft', 'configured', 'active', 'paused'].includes(item.status) || !item.config || typeof item.config !== 'object' || Array.isArray(item.config))) {
    throw new Error('The server did not return saved drafts for this resource. Reload to check; no empty state has been confirmed.');
  }
  return response.items;
}

// Every stage belongs to the same mounted store/session and operation. A late result
// must not update a new editor, start a follow-up read, or refresh another store.
export async function runResourceMutation<T>({ api, path, kind, requestPath, options, isCurrent, onResult, onLoaded, onChanged }: {
  api: Requester; path: string; kind: ResourceKind; requestPath: string;
  options: NonNullable<Parameters<Requester>[1]>;
  isCurrent: () => boolean; onResult: (result: T) => void;
  onLoaded: (items: Resource[]) => void; onChanged: () => Promise<void>;
}): Promise<void> {
  if (!isCurrent()) return;
  const result = await api<T>(requestPath, options);
  if (!isCurrent()) return;
  onResult(result);
  if (!isCurrent()) return;
  const items = await loadResourceItems(api, path, kind, isCurrent);
  if (items === null || !isCurrent()) return;
  onLoaded(items);
  if (isCurrent()) await onChanged();
}
