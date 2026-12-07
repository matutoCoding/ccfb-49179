/**
 * IndexedDB 持久层：方案（Scenario）增删改查与克隆。
 * 数据库名 dc-flowsim，对象库 scenarios，keyPath=id，按 updatedAt 建索引。
 */
import type { Scenario } from '../types';

const DB_NAME = 'dc-flowsim';
const DB_VERSION = 1;
const STORE = 'scenarios';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        req.onsuccess = () => {
          t.oncomplete = () => {
            db.close();
            resolve(req.result);
          };
        };
        req.onerror = () => {
          db.close();
          reject(req.error);
        };
      }),
  );
}

export const scenarioStore = {
  async put(scenario: Scenario): Promise<void> {
    const record = { ...scenario, updatedAt: Date.now() };
    await tx('readwrite', (s) => s.put(record));
  },

  async get(id: string): Promise<Scenario | undefined> {
    return tx('readonly', (s) => s.get(id) as IDBRequest<Scenario | undefined>);
  },

  async list(): Promise<Scenario[]> {
    return tx('readonly', (s) => s.getAll() as IDBRequest<Scenario[]>).then((rows) =>
      [...rows].sort((a, b) => b.updatedAt - a.updatedAt),
    );
  },

  async remove(id: string): Promise<void> {
    await tx('readwrite', (s) => s.delete(id));
  },

  async clear(): Promise<void> {
    await tx('readwrite', (s) => s.clear());
  },
};

/** 深克隆方案（派生对比方案用） */
export function cloneScenario(source: Scenario, name: string, note = ''): Scenario {
  const now = Date.now();
  return {
    ...structuredClone(source),
    id: `scn_${Math.random().toString(36).slice(2, 9)}${now.toString(36).slice(-4)}`,
    name,
    createdAt: now,
    updatedAt: now,
    parentId: source.id,
    note: note || `派生自「${source.name}」`,
  };
}
