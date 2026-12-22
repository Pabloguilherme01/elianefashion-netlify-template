function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createMemoryAdmin(seed = {}) {
  const docs = new Map();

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
      return {
        doc(id) {
          return docRef(name, id);
        }
      };
    },
    async runTransaction(fn) {
      const writes = [];
      const transaction = {
        async get(ref) {
          return snapshotFor(ref.collection, ref.id);
        },
        set(ref, data, options) {
          writes.push({ type: 'set', ref, data, options });
        },
        update(ref, data) {
          writes.push({ type: 'update', ref, data });
        }
      };
      const result = await fn(transaction);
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
