/**
 * Firestore em memória para os testes do backend.
 * Cobre só o que o código usa: doc/get/create/set/update/delete, where (==, !=, in, >=,
 * array-contains), orderBy/limit/select/count, add, batch, getAll e runTransaction.
 */

type Data = Record<string, unknown>;

class FakeDocSnapshot {
  constructor(
    public readonly ref: FakeDocRef,
    private readonly value: Data | undefined,
  ) {}
  get id() {
    return this.ref.id;
  }
  get exists() {
    return this.value !== undefined;
  }
  data() {
    return this.value === undefined ? undefined : structuredClone(this.value);
  }
  get(field: string) {
    return this.value?.[field];
  }
}

class FakeDocRef {
  constructor(
    private readonly db: FakeFirestore,
    public readonly collectionName: string,
    public readonly id: string,
  ) {}
  private get store() {
    return this.db.collectionStore(this.collectionName);
  }
  async get() {
    return new FakeDocSnapshot(this, this.store.get(this.id));
  }
  async create(data: Data) {
    if (this.store.has(this.id)) throw new Error('ALREADY_EXISTS');
    this.store.set(this.id, structuredClone(data));
  }
  async set(data: Data, options?: { merge?: boolean }) {
    const base = options?.merge ? (this.store.get(this.id) ?? {}) : {};
    this.store.set(this.id, { ...base, ...structuredClone(data) });
  }
  async update(changes: Data) {
    const current = this.store.get(this.id);
    if (!current) throw new Error('NOT_FOUND');
    this.store.set(this.id, { ...current, ...structuredClone(changes) });
  }
  async delete() {
    this.store.delete(this.id);
  }
}

type Filter = { field: string; op: string; value: unknown };

class FakeQuery {
  constructor(
    protected readonly db: FakeFirestore,
    public readonly collectionName: string,
    private readonly filters: Filter[] = [],
    private readonly order: { field: string; dir: 'asc' | 'desc' }[] = [],
    private readonly max?: number,
  ) {}
  where(field: string, op: string, value: unknown) {
    return new FakeQuery(this.db, this.collectionName, [...this.filters, { field, op, value }], this.order, this.max);
  }
  orderBy(field: unknown, dir: 'asc' | 'desc' = 'asc') {
    const name = typeof field === 'string' ? field : '__name__';
    return new FakeQuery(this.db, this.collectionName, this.filters, [...this.order, { field: name, dir }], this.max);
  }
  limit(max: number) {
    return new FakeQuery(this.db, this.collectionName, this.filters, this.order, max);
  }
  select() {
    return this;
  }
  count() {
    return {
      get: async () => {
        const { size } = await this.get();
        return { data: () => ({ count: size }) };
      },
    };
  }
  async get() {
    const store = this.db.collectionStore(this.collectionName);
    let entries = [...store.entries()].filter(([, data]) =>
      this.filters.every(({ field, op, value }) => {
        const actual = data[field];
        if (op === '==') return actual === value;
        if (op === '!=') return actual !== undefined && JSON.stringify(actual) !== JSON.stringify(value);
        if (op === 'array-contains') return Array.isArray(actual) && actual.includes(value);
        if (op === 'in') return (value as unknown[]).includes(actual);
        if (op === '>=') return actual !== undefined && String(actual) >= String(value);
        throw new Error(`fake firestore: unsupported op ${op}`);
      }),
    );
    for (const { field, dir } of [...this.order].reverse()) {
      entries = entries.sort(([idA, a], [idB, b]) => {
        const left = String(field === '__name__' ? idA : a[field]);
        const right = String(field === '__name__' ? idB : b[field]);
        return dir === 'asc' ? left.localeCompare(right) : right.localeCompare(left);
      });
    }
    if (this.max !== undefined) entries = entries.slice(0, this.max);
    const docs = entries.map(
      ([id, data]) => new FakeDocSnapshot(new FakeDocRef(this.db, this.collectionName, id), structuredClone(data)),
    );
    return { docs, empty: docs.length === 0, size: docs.length };
  }
}

class FakeCollection extends FakeQuery {
  doc(id?: string) {
    return new FakeDocRef(this.db, this.collectionName, id ?? this.db.nextId());
  }
  async add(data: Data) {
    const ref = this.doc();
    await ref.create(data);
    return ref;
  }
}

export class FakeFirestore {
  private readonly stores = new Map<string, Map<string, Data>>();
  private counter = 0;

  nextId() {
    return `auto-${++this.counter}`;
  }

  collectionStore(name: string) {
    let store = this.stores.get(name);
    if (!store) {
      store = new Map();
      this.stores.set(name, store);
    }
    return store;
  }

  collection(name: string) {
    return new FakeCollection(this, name);
  }

  /** Atalho dos testes: grava um documento direto. */
  seed(collectionName: string, id: string, data: Data) {
    this.collectionStore(collectionName).set(id, structuredClone(data));
  }

  /** Atalho dos testes: lê um documento direto. */
  read(collectionName: string, id: string): Data | undefined {
    const value = this.collectionStore(collectionName).get(id);
    return value ? structuredClone(value) : undefined;
  }

  all(collectionName: string): [string, Data][] {
    return [...this.collectionStore(collectionName).entries()];
  }

  reset() {
    this.stores.clear();
  }

  async getAll(...refs: FakeDocRef[]) {
    return Promise.all(refs.map((ref) => ref.get()));
  }

  batch() {
    const ops: (() => Promise<void>)[] = [];
    return {
      create: (ref: FakeDocRef, data: Data) => void ops.push(() => ref.create(data)),
      set: (ref: FakeDocRef, data: Data) => void ops.push(() => ref.set(data)),
      update: (ref: FakeDocRef, data: Data) => void ops.push(() => ref.update(data)),
      delete: (ref: FakeDocRef) => void ops.push(() => ref.delete()),
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  }

  /**
   * Transações rodam uma de cada vez, como no Firestore de verdade (que é serializável:
   * transações concorrentes no mesmo documento são repetidas). Assim os testes de
   * concorrência (ex.: dois pagamentos ao mesmo tempo) refletem o comportamento real.
   */
  private transactionQueue: Promise<unknown> = Promise.resolve();

  runTransaction<T>(fn: (transaction: unknown) => Promise<T>): Promise<T> {
    const run = this.transactionQueue.then(() => this.runTransactionNow(fn));
    this.transactionQueue = run.catch(() => undefined);
    return run;
  }

  private async runTransactionNow<T>(fn: (transaction: unknown) => Promise<T>): Promise<T> {
    const writes: (() => Promise<void>)[] = [];
    const transaction = {
      get: (target: FakeDocRef | FakeQuery) => target.get(),
      create: (ref: FakeDocRef, data: Data) => void writes.push(() => ref.create(data)),
      set: (ref: FakeDocRef, data: Data, options?: { merge?: boolean }) =>
        void writes.push(() => ref.set(data, options)),
      update: (ref: FakeDocRef, data: Data) => void writes.push(() => ref.update(data)),
      delete: (ref: FakeDocRef) => void writes.push(() => ref.delete()),
    };
    const result = await fn(transaction);
    for (const write of writes) await write();
    return result;
  }
}
