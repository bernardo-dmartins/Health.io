import { DEFAULT_NOTIFICATIONS } from './notifications';
import { FOOD_BY_ID } from './localFoods';
import type { KV } from './storage';
import type { AppData, Food, MealEntry } from './types';

/**
 * Formato salvo v2:
 *  - "v2:meta": ficha, treinos, pesos, água, alimentos criados, favoritos, notificações
 *  - "v2:entries:AAAA-MM": refeições do mês
 * Salvar um registro regrava só o mês dele, e o histórico pode crescer por anos.
 */
export const META_KEY = 'v2:meta';
export const MONTH_PREFIX = 'v2:entries:';

export interface Migration {
  from: 'v1';
  at: string;
  v1Count: number;
  /** o formato antigo só é apagado depois de uma abertura que confirme os dados novos */
  v1Removed?: boolean;
}

export interface StoredMeta {
  version: 2;
  profile: AppData['profile'];
  workouts: AppData['workouts'];
  weights: AppData['weights'];
  water: AppData['water'];
  customFoods: AppData['customFoods'];
  favorites: AppData['favorites'];
  notifications: AppData['notifications'];
  migration?: Migration;
}

export const EMPTY_DATA: AppData = {
  profile: null,
  entries: [],
  workouts: [],
  weights: [],
  water: {},
  customFoods: [],
  favorites: [],
  notifications: DEFAULT_NOTIFICATIONS,
};

export const monthOf = (date: string) => date.slice(0, 7);

/** Campos da parte "meta", na ordem usada para detectar mudanças por referência */
export const metaFields = (d: AppData) =>
  [d.profile, d.workouts, d.weights, d.water, d.customFoods, d.favorites, d.notifications] as const;

export function metaOf(d: AppData, migration?: Migration): StoredMeta {
  return {
    version: 2,
    profile: d.profile,
    workouts: d.workouts,
    weights: d.weights,
    water: d.water,
    customFoods: d.customFoods,
    favorites: d.favorites,
    notifications: d.notifications,
    ...(migration ? { migration } : {}),
  };
}

/** Alimentos da base do app viram referência; os demais perdem só campos pesados que não são usados no histórico */
export function compactFood(f: Food): Food {
  if ((f.source === 'taco' || f.source === 'local') && FOOD_BY_ID.has(f.id)) {
    return { id: f.id, name: f.name, source: f.source, per100g: f.per100g };
  }
  const { measures: _m, category: _c, ...rest } = f;
  return rest;
}

export function hydrateFood(f: Food): Food {
  if (f.source === 'taco' || f.source === 'local') return FOOD_BY_ID.get(f.id) ?? f;
  return f;
}

export const compactEntry = (e: MealEntry): MealEntry => ({ ...e, food: compactFood(e.food) });
export const hydrateEntry = (e: MealEntry): MealEntry => ({ ...e, food: hydrateFood(e.food) });

export function groupByMonth(entries: MealEntry[]): Map<string, MealEntry[]> {
  const m = new Map<string, MealEntry[]>();
  for (const e of entries) {
    const k = monthOf(e.date);
    const list = m.get(k);
    if (list) list.push(e);
    else m.set(k, [e]);
  }
  return m;
}

/** Garante que dados vindos de backup ou do formato antigo tenham todos os campos */
export function normalizeData(raw: Partial<AppData>): AppData {
  return {
    ...EMPTY_DATA,
    ...raw,
    entries: Array.isArray(raw.entries) ? raw.entries : [],
    workouts: Array.isArray(raw.workouts) ? raw.workouts : [],
    weights: Array.isArray(raw.weights) ? raw.weights : [],
    customFoods: Array.isArray(raw.customFoods) ? raw.customFoods : [],
    favorites: Array.isArray(raw.favorites) ? raw.favorites : [],
    water: raw.water && typeof raw.water === 'object' ? raw.water : {},
    notifications: { ...DEFAULT_NOTIFICATIONS, ...(raw.notifications ?? {}) },
  };
}

/** Grava tudo (migração, importação de backup) e remove meses que não existem mais */
export async function writeAll(kv: KV, data: AppData, migration?: Migration): Promise<void> {
  const months = groupByMonth(data.entries);
  const existing = await kv.keys(MONTH_PREFIX);
  const set: [string, unknown][] = [[META_KEY, metaOf(data, migration)]];
  for (const [month, list] of months) set.push([MONTH_PREFIX + month, list.map(compactEntry)]);
  const keep = new Set(set.map(([k]) => k));
  await kv.write(
    set,
    existing.filter((k) => !keep.has(k)),
  );
}

export interface LoadResult {
  data: AppData;
  migration?: Migration;
  /** true quando os dados vieram do formato antigo mas não puderam ser gravados no novo */
  needsFullSave: boolean;
}

/**
 * Carrega os dados. Se só existir o formato antigo (v1), converte para o novo,
 * confere a gravação e mantém o antigo intacto até uma próxima abertura confirmar tudo.
 */
export async function loadAll(
  kv: KV,
  legacy: { read: () => Promise<string | null>; remove: () => Promise<void> },
): Promise<LoadResult | null> {
  const meta = await kv.get<StoredMeta>(META_KEY);
  if (meta) {
    const keys = (await kv.keys(MONTH_PREFIX)).sort();
    const months = await kv.getMany<MealEntry[]>(keys);
    const entries = months.flatMap((m) => (m ?? []).map(hydrateEntry));
    const { version: _v, migration, ...rest } = meta;
    const data = normalizeData({ ...rest, entries });
    if (migration && !migration.v1Removed && entries.length >= migration.v1Count) {
      try {
        await legacy.remove();
        migration.v1Removed = true;
        await kv.write([[META_KEY, metaOf(data, migration)]]);
      } catch (e) {
        console.warn('Não foi possível limpar o formato antigo', e);
      }
    }
    return { data, migration, needsFullSave: false };
  }

  const raw = await legacy.read();
  if (!raw) return null;
  const data = normalizeData(JSON.parse(raw) as Partial<AppData>);
  const migration: Migration = { from: 'v1', at: new Date().toISOString(), v1Count: data.entries.length };
  try {
    await writeAll(kv, data, migration);
    // confere se tudo foi gravado antes de confiar no formato novo
    const keys = await kv.keys(MONTH_PREFIX);
    const stored = await kv.getMany<MealEntry[]>(keys);
    const count = stored.reduce((a, m) => a + (m?.length ?? 0), 0);
    if (count !== data.entries.length || !(await kv.get(META_KEY))) throw new Error(`conferência falhou (${count}/${data.entries.length})`);
    return { data, migration, needsFullSave: false };
  } catch (e) {
    console.warn('Migração para o formato novo falhou; o formato antigo continua guardado', e);
    return { data, migration, needsFullSave: true };
  }
}

/**
 * Diário de alterações (só na web): guarda de forma síncrona, no momento do toque,
 * as partes que ainda não chegaram ao IndexedDB. Se o app for fechado ou recarregado
 * antes da gravação terminar, o diário é aplicado na próxima abertura.
 */
export const JOURNAL_KEY = '@macros/journal/v2';

export interface Journal {
  meta?: StoredMeta;
  months: Record<string, MealEntry[]>;
}

const ls = (): Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export const journal = {
  write(j: Journal) {
    try {
      ls()?.setItem(JOURNAL_KEY, JSON.stringify(j));
    } catch (e) {
      console.warn('Diário de alterações não gravado', e);
    }
  },
  read(): Journal | null {
    try {
      const raw = ls()?.getItem(JOURNAL_KEY);
      return raw ? (JSON.parse(raw) as Journal) : null;
    } catch {
      return null;
    }
  },
  clear() {
    try {
      ls()?.removeItem(JOURNAL_KEY);
    } catch {
      /* nada */
    }
  },
};

/** Aplica o diário sobre os dados carregados; devolve os meses que precisam ser regravados */
export function applyJournal(data: AppData, j: Journal): { data: AppData; months: string[]; meta: boolean } {
  const months = Object.keys(j.months ?? {});
  let next = data;
  if (j.meta) {
    const { version: _v, migration: _m, ...rest } = j.meta;
    next = normalizeData({ ...rest, entries: next.entries });
  }
  if (months.length) {
    const replaced = new Set(months);
    const byMonth = groupByMonth(next.entries.filter((e) => !replaced.has(monthOf(e.date))));
    for (const m of months) {
      const list = (j.months[m] ?? []).map(hydrateEntry);
      if (list.length) byMonth.set(m, list);
    }
    const entries = Array.from(byMonth.keys())
      .sort()
      .flatMap((k) => byMonth.get(k)!);
    next = { ...next, entries };
  }
  return { data: next, months, meta: !!j.meta };
}
