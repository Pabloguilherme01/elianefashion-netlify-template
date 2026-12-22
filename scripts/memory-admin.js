function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createMemoryAdmin(seed = {}, options = {}) {
  const docs = new Map();
  const retryTransactions = Boolean(options.retryTransactions);

  for (const [collection, records] of Object.entries(seed)) {
    for (const [id, data] of Object.entries(records)) {
      docs.set(`${collection}/${id}`, clone(data));
    }
  }

  function key(collection, id) {
    return `${collection}/${id}`;
  }

  function snapshotFor(collection, id) {
    const data = docs.get(key(collection, id));
    return {
      exists: data != null,
      id,
      data: () => clone(data)
    };
  }

  function applyWrite(collection, id, data, { merge = false, update = false } = {}) {
    const current = docs.get(key(collection, id));
    if (update && current == null) {
      throw new Error(`missing document ${collection}/${id}`);
    }
    const next = merge || update ? { ...(current || {}) } : {};
    for (const [field, value] of Object.entries(data)) {
      if (value && value.__increment != null) {
        next[field] = Number(next[field] || 0) + Number(value.__increment);
      } else {
        next[field] = clone(value);
      }
    }
    docs.set(key(collection, id), next);
  }

  function docRef(collection, id) {
    return {
      id,
      collection,
      async get() {
        return snapshotFor(collection, id);
      },
      async set(data, options) {
        applyWrite(collection, id, data, { merge: Boolean(options?.merge) });
      },
      async update(data) {
        applyWrite(collection, id, data, { update: true, merge: true });
      }
    };
  }

  const db = {
    collection(name) {
      const filters = [];
      const api = {
        doc(id) {
          return docRef(name, id);
        },
        where(field, op, value) {
          filters.push({ field, op, value });
          return api;
        },
        async get() {
          const matched = [];
          for (const [docKey, data] of docs.entries()) {
            if (!docKey.startsWith(`${name}/`)) continue;
            const id = docKey.slice(name.length + 1);
            const ok = filters.every(({ field, op, value }) => {
              if (op === '==') return data[field] === value;
              if (op === '<=') return data[field] <= value;
              return false;
            });
            if (!ok) continue;
            matched.push({
              id,
              exists: true,
              data: () => clone(data),
              ref: docRef(name, id)
            });
          }
          return { docs: matched, empty: matched.length === 0 };
        }
      };
      return api;
    },
    async runTransaction(fn) {
      const execute = async () => {
        const writes = [];
        let wrote = false;
        const transaction = {
          async get(ref) {
            if (wrote) {
              throw new Error('Firestore transactions require all reads to be executed before all writes.');
            }
            return snapshotFor(ref.collection, ref.id);
          },
          set(ref, data, options) {
            wrote = true;
            writes.push({ type: 'set', ref, data, options });
          },
          update(ref, data) {
            wrote = true;
            writes.push({ type: 'update', ref, data });
          }
        };
        const result = await fn(transaction);
        return { result, writes };
      };

      if (retryTransactions) {
        await execute();
      }
      const { result, writes } = await execute();
      for (const write of writes) {
        if (write.type === 'set') {
          applyWrite(write.ref.collection, write.ref.id, write.data, { merge: Boolean(write.options?.merge) });
        } else {
          applyWrite(write.ref.collection, write.ref.id, write.data, { update: true, merge: true });
        }
      }
      return result;
    },
    read(collection, id) {
      return clone(docs.get(key(collection, id)));
    }
  };

  function firestore() {
    return db;
  }
  firestore.FieldValue = {
    increment(amount) {
      return { __increment: amount };
    }
  };

  return { firestore, db };
}

module.exports = { createMemoryAdmin };
