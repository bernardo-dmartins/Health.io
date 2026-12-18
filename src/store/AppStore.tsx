import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { todayKey, uid } from '@/lib/dates';
import { FOOD_BY_ID } from '@/lib/localFoods';
import { DEFAULT_NOTIFICATIONS, rescheduleAll } from '@/lib/notifications';
import { calculateTargets, macrosFor } from '@/lib/nutrition';
import {
  applyJournal,
  compactEntry,
  journal,
  Journal,
  EMPTY_DATA,
  loadAll,
  META_KEY,
  metaFields,
  metaOf,
  Migration,
  MONTH_PREFIX,
  monthOf,
  normalizeData,
  writeAll,
} from '@/lib/persistence';
import { getKV, legacy } from '@/lib/storage';
import type {
  AppData,
  Food,
  MacroTargets,
  MealEntry,
  MealType,
  NotificationSettings,
  Profile,
  Workout,
} from '@/lib/types';

const EMPTY: AppData = EMPTY_DATA;

interface Store {
  ready: boolean;
  data: AppData;
  /** Refeições agrupadas por data (AAAA-MM-DD), calculado uma vez por alteração */
  entriesByDate: ReadonlyMap<string, MealEntry[]>;
  /** Mensagem quando a última gravação falhou */
  saveError: string | null;
  targets: MacroTargets | null;
  saveProfile: (p: Omit<Profile, 'updatedAt'>) => void;
  addEntry: (input: { date: string; meal: MealType; food: Food; grams: number }) => MealEntry;
  updateEntry: (id: string, patch: { grams?: number; meal?: MealType; date?: string }) => void;
  removeEntry: (id: string) => void;
  copyMeal: (fromDate: string, meal: MealType, toDate: string) => number;
  addWorkout: (w: Omit<Workout, 'id' | 'createdAt'>) => Workout;
  removeWorkout: (id: string) => void;
  logWeight: (kg: number, date?: string) => void;
  addWater: (date: string, ml: number) => void;
  saveCustomFood: (f: Omit<Food, 'id' | 'source'> & { id?: string }) => Food;
  removeCustomFood: (id: string) => void;
  toggleFavorite: (food: Food) => void;
  saveNotifications: (s: NotificationSettings) => Promise<number>;
  exportJson: () => string;
  importData: (json: string) => void;
  resetAll: () => Promise<void>;
  recentFoods: (limit?: number) => Food[];
  favoriteFoods: () => Food[];
}

/** Compara a lista nova de refeições com a anterior e marca os meses que mudaram */
function diffEntries(prev: Map<string, MealEntry>, entries: MealEntry[], dirty: Set<string>): Map<string, MealEntry> {
  const next = new Map<string, MealEntry>();
  for (const e of entries) {
    next.set(e.id, e);
    const old = prev.get(e.id);
    if (old !== e) {
      dirty.add(monthOf(e.date));
      if (old && old.date !== e.date) dirty.add(monthOf(old.date));
    }
  }
  for (const [id, old] of prev) if (!next.has(id)) dirty.add(monthOf(old.date));
  return next;
}

const Ctx = createContext<Store | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [data, setData] = useState<AppData>(EMPTY);
  const [ready, setReady] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // controle de gravação incremental
  const dataRef = useRef<AppData>(EMPTY);
  const dirtyMonths = useRef(new Set<string>());
  const fullSave = useRef(false);
  const savedMeta = useRef<readonly unknown[] | null>(null);
  const migration = useRef<Migration | undefined>(undefined);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saving = useRef<Promise<void>>(Promise.resolve());
  /** última versão conhecida de cada registro, para descobrir quais meses mudaram */
  const knownEntries = useRef(new Map<string, MealEntry>());
  const knownList = useRef<MealEntry[] | null>(null);
  const flushRef = useRef<() => Promise<void>>(() => Promise.resolve());

  useEffect(() => {
    (async () => {
      try {
        const kv = await getKV();
        const loaded = await loadAll(kv, legacy);
        let d = loaded?.data ?? null;
        if (loaded) {
          migration.current = loaded.migration;
          fullSave.current = loaded.needsFullSave;
          savedMeta.current = loaded.needsFullSave ? null : metaFields(loaded.data);
        }
        // alterações que não chegaram a ser gravadas (app fechado logo após o toque)
        const pending = Platform.OS === 'web' ? journal.read() : null;
        if (pending) {
          const applied = applyJournal(d ?? EMPTY, pending);
          d = applied.data;
          applied.months.forEach((m) => dirtyMonths.current.add(m));
          if (applied.meta) savedMeta.current = null;
        }
        if (d) {
          dataRef.current = d;
          knownEntries.current = new Map(d.entries.map((e) => [e.id, e]));
          knownList.current = d.entries;
          setData(d);
          if (pending) saveTimer.current = setTimeout(() => flushRef.current(), 50);
        }
      } catch (e) {
        console.warn('Falha ao carregar dados', e);
        setSaveError('Não foi possível ler seus dados salvos.');
      } finally {
        setReady(true);
      }
    })();
  }, []);

  /** Grava só o que mudou: a parte "meta" (se mudou) e os meses marcados como alterados */
  const flush = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const run = async () => {
      const d = dataRef.current;
      if (d === EMPTY) return; // estado inicial / depois de "apagar tudo": nada a gravar
      const kv = await getKV();
      const fields = metaFields(d);
      if (fullSave.current) {
        fullSave.current = false;
        dirtyMonths.current.clear();
        try {
          await writeAll(kv, d, migration.current);
          savedMeta.current = fields;
          setSaveError(null);
          if (!dirtyMonths.current.size && dataRef.current === d) journal.clear();
        } catch (e) {
          fullSave.current = true;
          throw e;
        }
        return;
      }
      const months = Array.from(dirtyMonths.current);
      const metaChanged = !savedMeta.current || fields.some((v, i) => v !== savedMeta.current![i]);
      if (!months.length && !metaChanged) return;
      dirtyMonths.current.clear();
      const set: [string, unknown][] = [];
      const remove: string[] = [];
      if (metaChanged) set.push([META_KEY, metaOf(d, migration.current)]);
      for (const month of months) {
        const list = d.entries.filter((e) => monthOf(e.date) === month).map(compactEntry);
        if (list.length) set.push([MONTH_PREFIX + month, list]);
        else remove.push(MONTH_PREFIX + month);
      }
      try {
        await kv.write(set, remove);
        savedMeta.current = fields;
        setSaveError(null);
        // tudo gravado e nada novo pendente: o diário não é mais necessário
        if (!dirtyMonths.current.size && dataRef.current === d) journal.clear();
      } catch (e) {
        months.forEach((m) => dirtyMonths.current.add(m)); // tenta de novo na próxima alteração
        throw e;
      }
    };
    saving.current = saving.current
      .then(run)
      .catch((e) => {
        console.warn('Falha ao salvar dados', e);
        setSaveError('Não foi possível salvar as últimas alterações. Exporte um backup em Perfil → Backup.');
      });
    return saving.current;
  }, []);

  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  /** Registra o diário de alterações de forma síncrona (web) */
  const writeJournal = useCallback((d: AppData) => {
    if (Platform.OS !== 'web' || fullSave.current) return;
    const fields = metaFields(d);
    const metaChanged = !savedMeta.current || fields.some((v, i) => v !== savedMeta.current![i]);
    const months = Array.from(dirtyMonths.current);
    if (!metaChanged && !months.length) return;
    const j: Journal = { months: {} };
    if (metaChanged) j.meta = metaOf(d, migration.current);
    for (const m of months) j.months[m] = d.entries.filter((e) => monthOf(e.date) === m).map(compactEntry);
    journal.write(j);
  }, []);

  /**
   * Aplica uma alteração: atualiza a referência na hora, descobre os meses afetados,
   * grava o diário (síncrono) e agenda a gravação no armazenamento principal.
   */
  const commit = useCallback(
    (next: AppData) => {
      dataRef.current = next;
      // compara com a versão anterior só quando a lista de refeições mudou (água, treino etc. não passam aqui)
      if (next.entries !== knownList.current) {
        knownList.current = next.entries;
        knownEntries.current = diffEntries(knownEntries.current, next.entries, dirtyMonths.current);
      }
      writeJournal(next);
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(flush, 300);
      setData(next);
    },
    [flush, writeJournal],
  );

  // grava na hora quando o app vai para segundo plano ou a página é fechada
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') flush();
    });
    const onHide = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'hidden') flush();
    };
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.addEventListener('pagehide', onHide);
      document.addEventListener('visibilitychange', onHide);
    }
    return () => {
      sub.remove();
      if (Platform.OS === 'web' && typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onHide);
        document.removeEventListener('visibilitychange', onHide);
      }
    };
  }, [flush]);


  const update = useCallback((fn: (d: AppData) => AppData) => commit(fn(dataRef.current)), [commit]);

  const entriesByDate = useMemo(() => {
    const m = new Map<string, MealEntry[]>();
    for (const e of data.entries) {
      const list = m.get(e.date);
      if (list) list.push(e);
      else m.set(e.date, [e]);
    }
    return m;
  }, [data.entries]);

  const saveProfile = useCallback<Store['saveProfile']>(
    (p) =>
      update((d) => {
        const today = todayKey();
        const weights =
          !d.profile || d.profile.weightKg !== p.weightKg
            ? [...d.weights.filter((w) => w.date !== today), { date: today, kg: p.weightKg }]
            : d.weights;
        return { ...d, profile: { ...p, updatedAt: new Date().toISOString() }, weights };
      }),
    [update],
  );

  const addEntry = useCallback<Store['addEntry']>(
    ({ date, meal, food, grams }) => {
      const entry: MealEntry = {
        id: uid(),
        date,
        meal,
        food,
        grams,
        macros: macrosFor(food, grams),
        createdAt: new Date().toISOString(),
      };
      update((d) => ({ ...d, entries: [...d.entries, entry] }));
      return entry;
    },
    [update],
  );

  const updateEntry = useCallback<Store['updateEntry']>(
    (id, patch) =>
      update((d) => ({
        ...d,
        entries: d.entries.map((e) => {
          if (e.id !== id) return e;
          const grams = patch.grams ?? e.grams;
          return { ...e, ...patch, grams, macros: macrosFor(e.food, grams) };
        }),
      })),
    [update],
  );

  const removeEntry = useCallback<Store['removeEntry']>(
    (id) =>
      update((d) => ({ ...d, entries: d.entries.filter((e) => e.id !== id) })),
    [update],
  );

  const copyMeal = useCallback<Store['copyMeal']>(
    (fromDate, meal, toDate) => {
      const src = (entriesByDate.get(fromDate) ?? []).filter((e) => e.meal === meal);
      if (!src.length) return 0;
      const now = new Date().toISOString();
      update((d) => ({
        ...d,
        entries: [...d.entries, ...src.map((e) => ({ ...e, id: uid(), date: toDate, createdAt: now }))],
      }));
      return src.length;
    },
    [entriesByDate, update],
  );

  const addWorkout = useCallback<Store['addWorkout']>(
    (w) => {
      const workout: Workout = { ...w, id: uid(), createdAt: new Date().toISOString() };
      update((d) => ({ ...d, workouts: [...d.workouts, workout] }));
      return workout;
    },
    [update],
  );

  const removeWorkout = useCallback<Store['removeWorkout']>(
    (id) => update((d) => ({ ...d, workouts: d.workouts.filter((w) => w.id !== id) })),
    [update],
  );

  const logWeight = useCallback<Store['logWeight']>(
    (kg, date = todayKey()) =>
      update((d) => ({
        ...d,
        weights: [...d.weights.filter((w) => w.date !== date), { date, kg }].sort((a, b) =>
          a.date.localeCompare(b.date),
        ),
        profile: d.profile && date === todayKey() ? { ...d.profile, weightKg: kg } : d.profile,
      })),
    [update],
  );

  const addWater = useCallback<Store['addWater']>(
    (date, ml) =>
      update((d) => ({ ...d, water: { ...d.water, [date]: Math.max((d.water[date] ?? 0) + ml, 0) } })),
    [update],
  );

  const saveCustomFood = useCallback<Store['saveCustomFood']>(
    (f) => {
      const food: Food = { ...f, id: f.id ?? `custom:${uid()}`, source: 'custom' };
      update((d) => ({
        ...d,
        customFoods: [food, ...d.customFoods.filter((c) => c.id !== food.id)],
      }));
      return food;
    },
    [update],
  );

  const removeCustomFood = useCallback<Store['removeCustomFood']>(
    (id) =>
      update((d) => ({
        ...d,
        customFoods: d.customFoods.filter((c) => c.id !== id),
        favorites: d.favorites.filter((f) => f !== id),
      })),
    [update],
  );

  const toggleFavorite = useCallback<Store['toggleFavorite']>(
    (food) =>
      update((d) => {
        const isFav = d.favorites.includes(food.id);
        // alimentos da API são guardados como "custom" para continuarem disponíveis offline
        const customFoods =
          !isFav && food.source === 'openfoodfacts' && !d.customFoods.some((c) => c.id === food.id)
            ? [food, ...d.customFoods]
            : d.customFoods;
        return {
          ...d,
          customFoods,
          favorites: isFav ? d.favorites.filter((f) => f !== food.id) : [...d.favorites, food.id],
        };
      }),
    [update],
  );

  const saveNotifications = useCallback<Store['saveNotifications']>(
    async (s) => {
      update((d) => ({ ...d, notifications: s }));
      return rescheduleAll(s);
    },
    [update],
  );

  const exportJson = useCallback<Store['exportJson']>(
    () => JSON.stringify({ app: 'macros', version: 1, exportedAt: new Date().toISOString(), data }),
    [data],
  );

  const importData = useCallback<Store['importData']>((json) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json.trim());
    } catch {
      throw new Error('O conteúdo não é um backup válido (JSON).');
    }
    // aceita o formato atual ({ app, version, data }) e o formato antigo (dados direto)
    const raw = (parsed && typeof parsed === 'object' && 'data' in parsed ? (parsed as { data: unknown }).data : parsed) as
      | Partial<AppData>
      | null;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) {
      throw new Error('Esse arquivo não parece ser um backup do Macros.');
    }
    fullSave.current = true;
    journal.clear();
    commit(normalizeData(raw));
  }, [commit]);

  const resetAll = useCallback(async () => {
    await saving.current;
    const kv = await getKV();
    const keys = await kv.keys(MONTH_PREFIX);
    await kv.write([], [META_KEY, ...keys]);
    await legacy.remove().catch(() => {});
    journal.clear();
    await rescheduleAll({ ...DEFAULT_NOTIFICATIONS, enabled: false });
    migration.current = undefined;
    savedMeta.current = null;
    dirtyMonths.current.clear();
    knownEntries.current = new Map();
    knownList.current = null;
    fullSave.current = false;
    dataRef.current = EMPTY;
    setData(EMPTY);
  }, []);

  const recentFoods = useCallback<Store['recentFoods']>(
    (limit = 20) => {
      const seen = new Set<string>();
      const out: Food[] = [];
      for (let i = data.entries.length - 1; i >= 0 && out.length < limit; i--) {
        const f = data.entries[i].food;
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        out.push(f);
      }
      return out;
    },
    [data.entries],
  );

  const favoriteFoods = useCallback<Store['favoriteFoods']>(() => {
    const custom = new Map(data.customFoods.map((f) => [f.id, f]));
    const missing = new Set<string>();
    const found = data.favorites.map((id) => {
      const f = custom.get(id) ?? FOOD_BY_ID.get(id);
      if (!f) missing.add(id);
      return f;
    });
    // só procura no histórico os favoritos que não estão nas bases (raro)
    if (missing.size) {
      const fromHistory = new Map<string, Food>();
      for (let i = data.entries.length - 1; i >= 0 && fromHistory.size < missing.size; i--) {
        const f = data.entries[i].food;
        if (missing.has(f.id) && !fromHistory.has(f.id)) fromHistory.set(f.id, f);
      }
      return data.favorites.map((id, i) => found[i] ?? fromHistory.get(id)).filter((f): f is Food => !!f);
    }
    return found.filter((f): f is Food => !!f);
  }, [data.customFoods, data.entries, data.favorites]);

  const targets = useMemo(() => (data.profile ? calculateTargets(data.profile) : null), [data.profile]);

  const value: Store = {
    ready,
    data,
    entriesByDate,
    saveError,
    targets,
    saveProfile,
    addEntry,
    updateEntry,
    removeEntry,
    copyMeal,
    addWorkout,
    removeWorkout,
    logWeight,
    addWater,
    saveCustomFood,
    removeCustomFood,
    toggleFavorite,
    saveNotifications,
    exportJson,
    importData,
    resetAll,
    recentFoods,
    favoriteFoods,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useStore(): Store {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useStore precisa estar dentro de <AppProvider>');
  return ctx;
}
