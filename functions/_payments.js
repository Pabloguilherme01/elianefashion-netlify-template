const PAID_STATUSES = new Set(['approved']);
const RELEASE_STATUSES = new Set(['cancelled', 'rejected', 'refunded', 'charged_back']);
const HOLD_STATUSES = new Set(['pending', 'in_process', 'in_mediation', 'authorized']);
const RESERVATION_TTL_MS = 30 * 60 * 1000;
const RESERVATION_RELEASE_GRACE_MS = 15 * 60 * 1000;
const RECAPTURE_STATUSES = new Set(['cancelled', 'refunded', 'charged_back', 'paid_unfulfilled']);
const ACTIVE_PAYMENT_STATUSES = new Set(['pending', 'in_process', 'in_mediation', 'authorized', 'approved']);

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

function reservationDeadline(now = Date.now()) {
  return new Date(now + RESERVATION_TTL_MS).toISOString();
}

function paymentOwnsOrder(order, payment) {
  if (!order.paymentId) return true;
  return String(order.paymentId) === String(payment.id);
}

function isPastReservationWindow(order, now = Date.now()) {
  if (!order || order.status !== 'reserved') return false;
  const deadline = Date.parse(order.reservedUntil || '');
  return Number.isFinite(deadline) && deadline + RESERVATION_RELEASE_GRACE_MS <= now;
}

function isExpiredReservation(order, now = Date.now()) {
  return isPastReservationWindow(order, now) && !order.paymentId;
}

function hasActivePayment(payments) {
  return (payments || []).some((payment) => ACTIVE_PAYMENT_STATUSES.has(payment?.status));
}

async function reserveOrder({ db, admin, orderId, requested, now = Date.now() }) {
  const orderRef = db.collection('pedidos').doc(orderId);
  let reservedItems = [];
  const reservedUntil = reservationDeadline(now);

  await db.runTransaction(async (transaction) => {
    reservedItems = [];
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
      reservedUntil,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString()
    });
  });

  return { orderId, items: reservedItems, total: orderTotal(reservedItems), reservedUntil };
}

async function readProductSnapshots(transaction, db, items) {
  const snapshots = [];
  for (const item of items || []) {
    const ref = db.collection('produtos').doc(item.id);
    snapshots.push({ item, ref, snapshot: await transaction.get(ref) });
  }
  return snapshots;
}

function restockSnapshots(transaction, admin, snapshots) {
  for (const { item, ref, snapshot } of snapshots) {
    if (!snapshot.exists) continue;
    transaction.update(ref, { estoque: admin.firestore.FieldValue.increment(item.quantity) });
  }
}

async function restockItems(transaction, db, admin, items) {
  const snapshots = await readProductSnapshots(transaction, db, items);
  restockSnapshots(transaction, admin, snapshots);
}

async function releaseReservation({ db, admin, orderId, reason, requireExpired = false, allowBound = false, now = Date.now() }) {
  const orderRef = db.collection('pedidos').doc(orderId);
  let released = false;
  await db.runTransaction(async (transaction) => {
    released = false;
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) return;
    const order = snapshot.data() || {};
    if (order.status !== 'reserved') return;
    if (requireExpired && !isPastReservationWindow(order, now)) return;
    if (requireExpired && order.paymentId && !allowBound) return;
    const products = await readProductSnapshots(transaction, db, order.items);
    restockSnapshots(transaction, admin, products);
    transaction.update(orderRef, {
      status: 'cancelled',
      cancelReason: reason || 'reservation_released',
      updatedAt: new Date().toISOString()
    });
    released = true;
  });
  return released;
}

async function bindActivePayment({ db, orderId, payments }) {
  const active = [...(payments || [])]
    .filter((payment) => ACTIVE_PAYMENT_STATUSES.has(payment?.status) && payment?.id != null)
    .sort((left, right) => Number(right.status === 'approved') - Number(left.status === 'approved'))[0];
  if (!active) return false;

  const orderRef = db.collection('pedidos').doc(orderId);
  let bound = false;
  await db.runTransaction(async (transaction) => {
    bound = false;
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) return;
    const order = snapshot.data() || {};
    if (order.status !== 'reserved') return;
    if (order.paymentId && order.lastPaymentStatus === 'approved') return;
    transaction.update(orderRef, {
      paymentId: String(active.id),
      lastPaymentStatus: active.status,
      updatedAt: new Date().toISOString()
    });
    bound = true;
  });
  return bound;
}

function paymentForOrder(payment, orderId) {
  return {
    ...payment,
    id: payment.id,
    external_reference: payment.external_reference || orderId
  };
}

async function releaseExpiredReservations({ db, admin, now = Date.now(), searchPayments, getPayment }) {
  const snapshot = await db.collection('pedidos').where('status', '==', 'reserved').get();
  const released = [];
  for (const doc of snapshot.docs || []) {
    try {
      const order = doc.data() || {};
      if (!isPastReservationWindow(order, now)) continue;

      let payments = [];
      if (typeof searchPayments === 'function') {
        payments = await searchPayments(doc.id);
      }

      const approved = (payments || []).find((payment) => payment?.status === 'approved' && payment?.id != null);
      if (approved) {
        const fullPayment = typeof getPayment === 'function'
          ? await getPayment(String(approved.id))
          : paymentForOrder(approved, doc.id);
        await applyPaymentUpdate({ db, admin, payment: paymentForOrder(fullPayment, doc.id) });
        continue;
      }

      if (hasActivePayment(payments)) {
        await bindActivePayment({ db, orderId: doc.id, payments });
        continue;
      }

      const didRelease = await releaseReservation({
        db,
        admin,
        orderId: doc.id,
        reason: 'reservation_expired',
        requireExpired: true,
        allowBound: true,
        now
      });
      if (didRelease) released.push(doc.id);
    } catch {
      // Keep sweeping remaining reservations if one order cannot be released.
    }
  }
  return released;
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

async function tryRecaptureStock(transaction, db, admin, order) {
  for (const item of order.items || []) {
    const ref = db.collection('produtos').doc(item.id);
    const productSnap = await transaction.get(ref);
    const stock = Number(productSnap.data()?.estoque);
    if (!productSnap.exists || !Number.isFinite(stock) || stock < item.quantity) {
      return false;
    }
  }
  for (const item of order.items || []) {
    const ref = db.collection('produtos').doc(item.id);
    transaction.update(ref, { estoque: admin.firestore.FieldValue.increment(-item.quantity) });
  }
  return true;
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

    const retryUnfulfilledCapture = order.status === 'paid_unfulfilled' && decision.action === 'capture';
    if (previous && previous.status === payment.status && previous.orderStatus === order.status && !retryUnfulfilledCapture) {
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
      if (order.status === 'paid' || order.status === 'paid_unfulfilled') {
        return { ok: true, ignored: true, reason: 'order_already_captured', orderId, status: order.status };
      }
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
      const settled = order.status === 'paid' || order.status === 'paid_unfulfilled';
      if (settled && order.paymentId && !paymentOwnsOrder(order, payment)) {
        transaction.set(processedRef, {
          paymentId: String(payment.id),
          orderId,
          status: payment.status,
          orderStatus: order.status,
          ignored: 'payment_mismatch',
          updatedAt: new Date().toISOString()
        });
        return { ok: true, ignored: true, reason: 'payment_mismatch', orderId, status: order.status };
      }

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

      if (RECAPTURE_STATUSES.has(order.status)) {
        const recaptured = await tryRecaptureStock(transaction, db, admin, order);
        if (!recaptured) {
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
      if (!paymentOwnsOrder(order, payment)) {
        transaction.set(processedRef, {
          paymentId: String(payment.id),
          orderId,
          status: payment.status,
          orderStatus: order.status,
          ignored: 'payment_mismatch',
          updatedAt: new Date().toISOString()
        });
        return { ok: true, ignored: true, reason: 'payment_mismatch', orderId, status: order.status };
      }

      if (order.status === 'reserved' || order.status === 'paid') {
        await restockItems(transaction, db, admin, order.items);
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
  RESERVATION_TTL_MS,
  RESERVATION_RELEASE_GRACE_MS,
  parseItems,
  orderTotal,
  amountsMatch,
  headerValue,
  queryValue,
  notificationUrl,
  reservationDeadline,
  paymentOwnsOrder,
  isExpiredReservation,
  isPastReservationWindow,
  reserveOrder,
  releaseReservation,
  releaseExpiredReservations,
  attachPreference,
  classifyPayment,
  applyPaymentUpdate
};
