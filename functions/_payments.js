const PAID_STATUSES = new Set(['approved']);
const RELEASE_STATUSES = new Set(['cancelled', 'rejected', 'refunded', 'charged_back']);
const HOLD_STATUSES = new Set(['pending', 'in_process', 'in_mediation', 'authorized']);

function parseItems(event) {
  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    throw Object.assign(new Error('INVALID_ITEMS'), { statusCode: 400 });
  }
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 20) {
    throw Object.assign(new Error('INVALID_ITEMS'), { statusCode: 400 });
  }

  const aggregated = new Map();
  for (const item of body.items) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (typeof item?.quantidade === 'boolean') {
      throw Object.assign(new Error('INVALID_ITEMS'), { statusCode: 400 });
    }
    const quantity = Number(item?.quantidade);
    if (!id || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      throw Object.assign(new Error('INVALID_ITEMS'), { statusCode: 400 });
    }
    aggregated.set(id, (aggregated.get(id) || 0) + quantity);
  }

  const items = [...aggregated.entries()].map(([id, quantity]) => {
    if (quantity > 20) {
      throw Object.assign(new Error('INVALID_ITEMS'), { statusCode: 400 });
    }
    return { id, quantity };
  });

  if (items.length === 0 || items.length > 20) {
    throw Object.assign(new Error('INVALID_ITEMS'), { statusCode: 400 });
  }
  return items;
}

function orderTotal(items) {
  return items.reduce((sum, item) => sum + Number(item.unit_price) * Number(item.quantity), 0);
}

function amountsMatch(expected, actual) {
  return Number.isFinite(expected) && Number.isFinite(actual) && Math.abs(expected - actual) < 0.009;
}

function headerValue(event, name) {
  const headers = event.headers || {};
  const match = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return match ? headers[match] : undefined;
}

function queryValue(event, name) {
  const params = event.queryStringParameters || {};
  if (params[name]) return params[name];
  if (name === 'data.id' && params.id) return params.id;
  const raw = event.rawQuery || '';
  if (!raw) return undefined;
  const search = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  return search.get(name) || undefined;
}

function notificationUrl() {
  return `${String(process.env.URL_BASE).replace(/\/$/, '')}/.netlify/functions/payment-webhook`;
}

async function reserveOrder({ db, admin, orderId, requested }) {
  const orderRef = db.collection('pedidos').doc(orderId);
  const reservedItems = [];

  await db.runTransaction(async (transaction) => {
    const snapshots = [];
    for (const item of requested) {
      const ref = db.collection('produtos').doc(item.id);
      snapshots.push({ item, ref, snapshot: await transaction.get(ref) });
    }

    for (const { item, snapshot } of snapshots) {
      if (!snapshot.exists) throw Object.assign(new Error('PRODUCT_NOT_FOUND'), { statusCode: 400 });
      const data = snapshot.data() || {};
      const price = Number(data.preco);
      const stock = Number(data.estoque);
      if (!data.nome || !Number.isFinite(price) || price <= 0 || !Number.isFinite(stock) || stock < item.quantity) {
        throw Object.assign(new Error('PRODUCT_UNAVAILABLE'), { statusCode: 400 });
      }
      reservedItems.push({
        id: item.id,
        title: String(data.nome).slice(0, 120),
        quantity: item.quantity,
        unit_price: price,
        currency_id: 'BRL'
      });
    }

    for (const { item, ref } of snapshots) {
      transaction.update(ref, { estoque: admin.firestore.FieldValue.increment(-item.quantity) });
    }

    transaction.set(orderRef, {
      status: 'reserved',
      items: reservedItems,
      total: orderTotal(reservedItems),
      currency_id: 'BRL',
      preferenceId: null,
      paymentId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  });

  return { orderId, items: reservedItems, total: orderTotal(reservedItems) };
}

async function releaseReservation({ db, admin, orderId, reason }) {
  const orderRef = db.collection('pedidos').doc(orderId);
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) return;
    const order = snapshot.data() || {};
    if (order.status !== 'reserved') return;
    for (const item of order.items || []) {
      const ref = db.collection('produtos').doc(item.id);
      transaction.update(ref, { estoque: admin.firestore.FieldValue.increment(item.quantity) });
    }
    transaction.update(orderRef, {
      status: 'cancelled',
      cancelReason: reason || 'reservation_released',
      updatedAt: new Date().toISOString()
    });
  });
}

async function attachPreference({ db, orderId, preferenceId }) {
  await db.collection('pedidos').doc(orderId).update({
    preferenceId,
    updatedAt: new Date().toISOString()
  });
}

function classifyPayment(payment, order) {
  if (!payment || payment.live_mode === true) {
    return { action: 'reject_live', status: order.status };
  }
  if (payment.currency_id && payment.currency_id !== 'BRL') {
    return { action: 'reject_mismatch', status: order.status };
  }
  if (!amountsMatch(Number(order.total), Number(payment.transaction_amount))) {
    return { action: 'reject_mismatch', status: order.status };
  }

  const refunded = Number(payment.transaction_amount_refunded || 0);
  if (payment.status === 'refunded' || payment.status === 'charged_back' || refunded >= Number(order.total)) {
    return { action: 'release', status: payment.status === 'charged_back' ? 'charged_back' : 'refunded' };
  }
  if (PAID_STATUSES.has(payment.status)) {
    return { action: 'capture', status: 'paid' };
  }
  if (RELEASE_STATUSES.has(payment.status)) {
    return { action: 'release', status: payment.status === 'rejected' ? 'cancelled' : payment.status };
  }
  if (HOLD_STATUSES.has(payment.status)) {
    return { action: 'hold', status: 'reserved' };
  }
  return { action: 'hold', status: order.status };
}

async function applyPaymentUpdate({ db, admin, payment }) {
  const orderId = typeof payment.external_reference === 'string' ? payment.external_reference.trim() : '';
  if (!orderId) {
    return { ok: true, ignored: true, reason: 'missing_external_reference' };
  }

  const orderRef = db.collection('pedidos').doc(orderId);
  const processedRef = db.collection('pagamentos_processados').doc(String(payment.id));

  return db.runTransaction(async (transaction) => {
    const [orderSnap, processedSnap] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(processedRef)
    ]);

    if (!orderSnap.exists) {
      return { ok: false, retry: true, reason: 'order_not_found' };
    }

    const order = orderSnap.data() || {};
    const decision = classifyPayment(payment, order);
    const previous = processedSnap.exists ? processedSnap.data() || {} : null;

    if (previous && previous.status === payment.status && previous.orderStatus === order.status) {
      return { ok: true, duplicate: true, orderId, status: order.status };
    }

    if (decision.action === 'reject_live' || decision.action === 'reject_mismatch') {
      transaction.set(processedRef, {
        paymentId: String(payment.id),
        orderId,
        status: payment.status || null,
        orderStatus: order.status,
        rejected: decision.action,
        updatedAt: new Date().toISOString()
      }, { merge: true });
      return { ok: true, ignored: true, reason: decision.action, orderId };
    }

    if (decision.action === 'hold') {
      transaction.update(orderRef, {
        paymentId: String(payment.id),
        lastPaymentStatus: payment.status,
        updatedAt: new Date().toISOString()
      });
      transaction.set(processedRef, {
        paymentId: String(payment.id),
        orderId,
        status: payment.status,
        orderStatus: order.status,
        updatedAt: new Date().toISOString()
      });
      return { ok: true, orderId, status: order.status, held: true };
    }

    if (decision.action === 'capture') {
      if (order.status === 'paid') {
        transaction.set(processedRef, {
          paymentId: String(payment.id),
          orderId,
          status: payment.status,
          orderStatus: 'paid',
          updatedAt: new Date().toISOString()
        });
        return { ok: true, duplicate: true, orderId, status: 'paid' };
      }

      if (order.status === 'cancelled' || order.status === 'refunded' || order.status === 'charged_back') {
        for (const item of order.items || []) {
          const ref = db.collection('produtos').doc(item.id);
          const productSnap = await transaction.get(ref);
          const stock = Number(productSnap.data()?.estoque);
          if (!productSnap.exists || !Number.isFinite(stock) || stock < item.quantity) {
            transaction.update(orderRef, {
              status: 'paid_unfulfilled',
              paymentId: String(payment.id),
              lastPaymentStatus: payment.status,
              updatedAt: new Date().toISOString()
            });
            transaction.set(processedRef, {
              paymentId: String(payment.id),
              orderId,
              status: payment.status,
              orderStatus: 'paid_unfulfilled',
              updatedAt: new Date().toISOString()
            });
            return { ok: true, orderId, status: 'paid_unfulfilled' };
          }
        }
        for (const item of order.items || []) {
          const ref = db.collection('produtos').doc(item.id);
          transaction.update(ref, { estoque: admin.firestore.FieldValue.increment(-item.quantity) });
        }
      }

      transaction.update(orderRef, {
        status: 'paid',
        paymentId: String(payment.id),
        lastPaymentStatus: payment.status,
        updatedAt: new Date().toISOString()
      });
      transaction.set(processedRef, {
        paymentId: String(payment.id),
        orderId,
        status: payment.status,
        orderStatus: 'paid',
        updatedAt: new Date().toISOString()
      });
      return { ok: true, orderId, status: 'paid' };
    }

    if (decision.action === 'release') {
      if (order.status === 'reserved' || order.status === 'paid') {
        for (const item of order.items || []) {
          const ref = db.collection('produtos').doc(item.id);
          transaction.update(ref, { estoque: admin.firestore.FieldValue.increment(item.quantity) });
        }
      }
      const nextStatus = decision.status === 'charged_back' ? 'charged_back' : (decision.status === 'refunded' ? 'refunded' : 'cancelled');
      transaction.update(orderRef, {
        status: nextStatus,
        paymentId: String(payment.id),
        lastPaymentStatus: payment.status,
        updatedAt: new Date().toISOString()
      });
      transaction.set(processedRef, {
        paymentId: String(payment.id),
        orderId,
        status: payment.status,
        orderStatus: nextStatus,
        updatedAt: new Date().toISOString()
      });
      return { ok: true, orderId, status: nextStatus };
    }

    return { ok: true, ignored: true, orderId };
  });
}

module.exports = {
  parseItems,
  orderTotal,
  amountsMatch,
  headerValue,
  queryValue,
  notificationUrl,
  reserveOrder,
  releaseReservation,
  attachPreference,
  classifyPayment,
  applyPaymentUpdate
};
