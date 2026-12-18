import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

/**
 * Armazenamento chave-valor do app.
 *
 * - Web (app instalado pela tela inicial): IndexedDB. Tem cota muito maior que o
 *   localStorage (~5 MB no Safari), grava de forma assíncrona e guarda objetos sem
 *   precisar converter para texto. Se o IndexedDB não estiver disponível (ex.: modo
 *   privado antigo), cai para o AsyncStorage.
 * - iOS/Android: AsyncStorage.
 */
export interface KV {
  get<T>(key: string): Promise<T | null>;
  getMany<T>(keys: string[]): Promise<(T | null)[]>;
  /** Grava e apaga várias chaves de uma vez (atômico no IndexedDB) */
  write(set: [string, unknown][], remove?: string[]): Promise<void>;
  keys(prefix: string): Promise<string[]>;
}

const DB_NAME = 'macros';
const STORE = 'kv';

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB bloqueado'));
  });
}

function indexedDbKV(db: IDBDatabase): KV {
  const store = (mode: IDBTransactionMode) => db.transaction(STORE, mode).objectStore(STORE);
  return {
    async get<T>(key: string) {
      const v = await idbRequest(store('readonly').get(key));
      return (v ?? null) as T | null;
    },
    async getMany<T>(keys: string[]) {
      const s = store('readonly');
      return Promise.all(keys.map((k) => idbRequest(s.get(k)).then((v) => (v ?? null) as T | null)));
    },
    write(set, remove = []) {
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const s = tx.objectStore(STORE);
        for (const [k, v] of set) s.put(v, k);
        for (const k of remove) s.delete(k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('Gravação cancelada'));
      });
    },
    async keys(prefix) {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      const ks = await idbRequest(store('readonly').getAllKeys(range));
      return ks.map(String);
    },
  };
}

const asyncStorageKV: KV = {
  async get<T>(key: string) {
    const raw = await AsyncStorage.getItem(key);
    return raw == null ? null : (JSON.parse(raw) as T);
  },
  async getMany<T>(keys: string[]) {
    if (!keys.length) return [];
    const pairs = await AsyncStorage.multiGet(keys);
    return pairs.map(([, raw]) => (raw == null ? null : (JSON.parse(raw) as T)));
  },
  async write(set, remove = []) {
    if (set.length) await AsyncStorage.multiSet(set.map(([k, v]) => [k, JSON.stringify(v)]));
    if (remove.length) await AsyncStorage.multiRemove(remove);
  },
  async keys(prefix) {
    const all = await AsyncStorage.getAllKeys();
    return all.filter((k) => k.startsWith(prefix));
  },
};

let kvPromise: Promise<KV> | null = null;

export function getKV(): Promise<KV> {
  if (!kvPromise) {
    kvPromise = (async () => {
      if (Platform.OS === 'web' && typeof indexedDB !== 'undefined') {
        try {
          const db = await openDb();
          // pede ao navegador para não apagar os dados sozinho quando faltar espaço
          globalThis.navigator?.storage?.persist?.().catch(() => {});
          return indexedDbKV(db);
        } catch (e) {
          console.warn('IndexedDB indisponível, usando armazenamento simples', e);
        }
      }
      return asyncStorageKV;
    })();
  }
  return kvPromise;
}

/** Formato antigo (v1): tudo em uma única chave de texto no AsyncStorage/localStorage */
export const LEGACY_KEY = '@macros/data/v1';

export const legacy = {
  read: () => AsyncStorage.getItem(LEGACY_KEY),
  remove: () => AsyncStorage.removeItem(LEGACY_KEY),
};
