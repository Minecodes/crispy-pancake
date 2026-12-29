type StoredItem = {
  created: number;
  value: unknown;
  expires?: number;
};

const store = new Map<string, StoredItem>();

export const storage = {
  set(key: string, value: unknown, expires?: Date | number): void {
    store.set(key, {
      created: Date.now(),
      value,
      expires: expires instanceof Date ? expires.getTime() : expires,
    });
  },
  get(key: string, raw?: boolean): unknown {
    const item = store.get(key);
    if (!item) return undefined;
    if (item.expires !== undefined && Date.now() > item.expires) {
      store.delete(key);
      return undefined;
    }
    return raw ? item : item.value;
  },
  delete(key: string): void {
    store.delete(key);
  },
  clearAll(): void {
    store.clear();
  },
  getAllKeys(): string[] {
    return Array.from(store.keys());
  },
};

export const localStorage = {
  get(): Record<string, unknown> | undefined {
    return undefined;
  },
};

export const sessionStorage = {
  get(): Record<string, unknown> | undefined {
    return undefined;
  },
};
