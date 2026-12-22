import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMemoryAdmin } = require('./memory-admin.js');
const { setRuntime, resetRuntime } = require('../functions/_runtime.js');
const { createHandler: createPaymentHandler } = require('../functions/create-payment.js');
const { createHandler: createWebhookHandler } = require('../functions/payment-webhook.js');
const { assertSandboxPaymentsEnabled } = require('../functions/_legacy-guard.js');
const { reserveOrder, applyPaymentUpdate, releaseExpiredReservations } = require('../functions/_payments.js');
const { handler: releaseExpiredHandler } = require('../functions/release-expired-reservations.js');

const SECRET = 'sandbox-webhook-secret';

function enableSandboxEnv(overrides = {}) {
  process.env.LEGACY_PAYMENTS_HOMOLOGATION = 'sandbox';
  process.env.MP_ACCESS_TOKEN = 'TEST-sandbox-token';
  process.env.MP_WEBHOOK_SECRET = SECRET;
  process.env.URL_BASE = 'https://sandbox.example.invalid';
  Object.assign(process.env, overrides);
}

function clearPaymentEnv() {
  delete process.env.LEGACY_PAYMENTS_HOMOLOGATION;
  delete process.env.MP_ACCESS_TOKEN;
  delete process.env.MP_WEBHOOK_SECRET;
  delete process.env.URL_BASE;
}

function sign({ dataId, requestId, ts, secret = SECRET }) {
  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const v1 = createHmac('sha256', secret).update(manifest).digest('hex');
  return `ts=${ts},v1=${v1}`;
}

function webhookEvent({ paymentId, requestId = 'req-1', ts = String(Math.floor(Date.now() / 1000)), signature, topic = 'payment' }) {
  return {
    httpMethod: 'POST',
    headers: {
      'x-signature': signature ?? sign({ dataId: paymentId, requestId, ts }),
      'x-request-id': requestId
    },
    queryStringParameters: { 'data.id': paymentId, type: topic },
    body: JSON.stringify({ type: topic, data: { id: paymentId } })
  };
}

test.beforeEach(() => {
  clearPaymentEnv();
  resetRuntime();
});

test.afterEach(() => {
  clearPaymentEnv();
  resetRuntime();
});

test('legacy payments fail closed without explicit sandbox homologation', async () => {
  process.env.MP_ACCESS_TOKEN = 'TEST-sandbox-token';
  process.env.MP_WEBHOOK_SECRET = SECRET;
  process.env.URL_BASE = 'https://sandbox.example.invalid';
  assert.throws(() => assertSandboxPaymentsEnabled(), /PAYMENTS_DISABLED/);

  const response = await createPaymentHandler()({
    httpMethod: 'POST',
    body: JSON.stringify({ items: [{ id: 'sku-1', quantidade: 1 }] })
  });
  assert.equal(response.statusCode, 503);
});

test('legacy payments refuse live Mercado Pago credentials', async () => {
  enableSandboxEnv({ MP_ACCESS_TOKEN: 'APP_USR-live-token' });
  const response = await createPaymentHandler()({
    httpMethod: 'POST',
    body: JSON.stringify({ items: [{ id: 'sku-1', quantidade: 1 }] })
  });
  assert.equal(response.statusCode, 503);
});

test('legacy payments refuse missing webhook secret', async () => {
  enableSandboxEnv();
  delete process.env.MP_WEBHOOK_SECRET;
  const response = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-1' }));
  assert.equal(response.statusCode, 503);
});

test('create-payment reserves stock transactionally from Firestore prices', async () => {
  enableSandboxEnv();
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 3 } }
  });
  let preferenceBody;
  setRuntime({
    getAdmin: () => admin,
    randomId: () => 'order-1',
    createPreference: async (body) => {
      preferenceBody = body;
      return { id: 'pref-1' };
    }
  });

  const response = await createPaymentHandler()({
    httpMethod: 'POST',
    body: JSON.stringify({
      items: [
        { id: 'sku-1', quantidade: 1, preco: 1 },
        { id: 'sku-1', quantidade: 1 }
      ]
    })
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { id: 'pref-1', orderId: 'order-1' });
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
  assert.equal(admin.db.read('pedidos', 'order-1').status, 'reserved');
  assert.equal(admin.db.read('pedidos', 'order-1').total, 160);
  assert.equal(preferenceBody.items[0].unit_price, 80);
  assert.equal(preferenceBody.external_reference, 'order-1');
  assert.match(preferenceBody.notification_url, /payment-webhook$/);
  assert.equal(preferenceBody.expires, true);
  assert.equal(typeof preferenceBody.expiration_date_to, 'string');
});

test('create-payment releases reservation when preference creation fails', async () => {
  enableSandboxEnv();
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 2 } }
  });
  setRuntime({
    getAdmin: () => admin,
    randomId: () => 'order-fail',
    createPreference: async () => {
      throw new Error('mp down');
    }
  });

  const response = await createPaymentHandler()({
    httpMethod: 'POST',
    body: JSON.stringify({ items: [{ id: 'sku-1', quantidade: 1 }] })
  });

  assert.equal(response.statusCode, 500);
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 2);
  assert.equal(admin.db.read('pedidos', 'order-fail').status, 'cancelled');
});

test('webhook rejects missing or forged signatures', async () => {
  enableSandboxEnv();
  const admin = createMemoryAdmin({
    pedidos: { 'order-1': { status: 'reserved', items: [{ id: 'sku-1', quantity: 1 }], total: 80 } },
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } }
  });
  setRuntime({
    getAdmin: () => admin,
    getPayment: async () => {
      throw new Error('should not fetch payment');
    }
  });

  const missing = await createWebhookHandler()({
    httpMethod: 'POST',
    headers: {},
    queryStringParameters: { 'data.id': 'pay-1', type: 'payment' },
    body: JSON.stringify({ type: 'payment', data: { id: 'pay-1' } })
  });
  assert.equal(missing.statusCode, 401);

  const forged = await createWebhookHandler()(webhookEvent({
    paymentId: 'pay-1',
    signature: sign({ dataId: 'pay-1', requestId: 'req-1', ts: String(Math.floor(Date.now() / 1000)), secret: 'wrong' })
  }));
  assert.equal(forged.statusCode, 401);
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
});

test('webhook rejects expired signatures', async () => {
  enableSandboxEnv();
  const staleTs = String(Math.floor(Date.now() / 1000) - 3600);
  const response = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-1', ts: staleTs }));
  assert.equal(response.statusCode, 401);
});

test('approved webhook captures reserved order idempotently', async () => {
  enableSandboxEnv();
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-1': {
        status: 'reserved',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        currency_id: 'BRL'
      }
    }
  });
  setRuntime({
    getAdmin: () => admin,
    getPayment: async () => ({
      id: 'pay-1',
      status: 'approved',
      live_mode: false,
      currency_id: 'BRL',
      transaction_amount: 80,
      external_reference: 'order-1'
    })
  });

  const first = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-1' }));
  const second = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-1', requestId: 'req-2' }));

  assert.equal(first.statusCode, 200);
  assert.equal(JSON.parse(first.body).status, 'paid');
  assert.equal(second.statusCode, 200);
  assert.equal(JSON.parse(second.body).duplicate, true);
  assert.equal(admin.db.read('pedidos', 'order-1').status, 'paid');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
});

test('cancelled and refunded webhooks restore reserved or paid stock once', async () => {
  enableSandboxEnv();
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 0 } },
    pedidos: {
      'order-1': {
        status: 'paid',
        paymentId: 'pay-9',
        items: [{ id: 'sku-1', quantity: 2, unit_price: 80 }],
        total: 160,
        currency_id: 'BRL'
      }
    }
  });
  setRuntime({
    getAdmin: () => admin,
    getPayment: async () => ({
      id: 'pay-9',
      status: 'refunded',
      live_mode: false,
      currency_id: 'BRL',
      transaction_amount: 160,
      transaction_amount_refunded: 160,
      external_reference: 'order-1'
    })
  });

  const first = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-9' }));
  const second = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-9', requestId: 'req-dup' }));

  assert.equal(JSON.parse(first.body).status, 'refunded');
  assert.equal(JSON.parse(second.body).duplicate, true);
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 2);
  assert.equal(admin.db.read('pedidos', 'order-1').status, 'refunded');
});

test('cancelled payment restores reserved stock', async () => {
  enableSandboxEnv();
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-2': {
        status: 'reserved',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        currency_id: 'BRL'
      }
    }
  });
  setRuntime({
    getAdmin: () => admin,
    getPayment: async () => ({
      id: 'pay-2',
      status: 'cancelled',
      live_mode: false,
      currency_id: 'BRL',
      transaction_amount: 80,
      external_reference: 'order-2'
    })
  });

  const response = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-2' }));
  assert.equal(JSON.parse(response.body).status, 'cancelled');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 2);
});

test('webhook ignores live-mode payments without changing stock', async () => {
  enableSandboxEnv();
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-3': {
        status: 'reserved',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80
      }
    }
  });
  setRuntime({
    getAdmin: () => admin,
    getPayment: async () => ({
      id: 'pay-live',
      status: 'approved',
      live_mode: true,
      currency_id: 'BRL',
      transaction_amount: 80,
      external_reference: 'order-3'
    })
  });

  const response = await createWebhookHandler()(webhookEvent({ paymentId: 'pay-live' }));
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).reason, 'reject_live');
  assert.equal(admin.db.read('pedidos', 'order-3').status, 'reserved');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
});

test('transaction retries do not duplicate reserved items', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 3 } }
  }, { retryTransactions: true });

  const reserved = await reserveOrder({
    db: admin.firestore(),
    admin,
    orderId: 'order-retry',
    requested: [{ id: 'sku-1', quantity: 2 }]
  });

  assert.equal(reserved.items.length, 1);
  assert.equal(reserved.total, 160);
  assert.equal(admin.db.read('pedidos', 'order-retry').items.length, 1);
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
});

test('paid_unfulfilled orders stay unfulfilled until stock can be recaptured', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 0 } },
    pedidos: {
      'order-4': {
        status: 'cancelled',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        currency_id: 'BRL'
      }
    }
  });
  const payment = {
    id: 'pay-4',
    status: 'approved',
    live_mode: false,
    currency_id: 'BRL',
    transaction_amount: 80,
    external_reference: 'order-4'
  };

  const first = await applyPaymentUpdate({ db: admin.firestore(), admin, payment });
  const second = await applyPaymentUpdate({ db: admin.firestore(), admin, payment });

  assert.equal(first.status, 'paid_unfulfilled');
  assert.equal(second.status, 'paid_unfulfilled');
  assert.equal(admin.db.read('pedidos', 'order-4').status, 'paid_unfulfilled');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 0);

  await admin.db.collection('produtos').doc('sku-1').update({ estoque: 1 });
  const third = await applyPaymentUpdate({ db: admin.firestore(), admin, payment });
  assert.equal(third.status, 'paid');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 0);
});

test('expired abandoned reservations restore stock', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-expired': {
        status: 'reserved',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        reservedUntil: '2020-01-01T00:00:00.000Z'
      }
    }
  });

  const released = await releaseExpiredReservations({
    db: admin.firestore(),
    admin,
    now: Date.parse('2026-12-22T00:00:00.000Z'),
    searchPayments: async () => []
  });

  assert.deepEqual(released, ['order-expired']);
  assert.equal(admin.db.read('pedidos', 'order-expired').status, 'cancelled');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 2);

  setRuntime({
    getAdmin: () => admin,
    now: () => Date.parse('2026-12-22T00:00:00.000Z'),
    searchPayments: async () => []
  });
  const response = await releaseExpiredHandler();
  assert.equal(response.statusCode, 200);
});

test('a different payment cannot release an already paid order', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 0 } },
    pedidos: {
      'order-5': {
        status: 'paid',
        paymentId: 'pay-approved',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        currency_id: 'BRL'
      }
    }
  });

  const result = await applyPaymentUpdate({
    db: admin.firestore(),
    admin,
    payment: {
      id: 'pay-failed',
      status: 'cancelled',
      live_mode: false,
      currency_id: 'BRL',
      transaction_amount: 80,
      external_reference: 'order-5'
    }
  });

  assert.equal(result.reason, 'payment_mismatch');
  assert.equal(admin.db.read('pedidos', 'order-5').status, 'paid');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 0);
});

test('expiry keeps reservations that already have an in-progress payment', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-pending': {
        status: 'reserved',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        reservedUntil: '2020-01-01T00:00:00.000Z'
      }
    }
  });

  const released = await releaseExpiredReservations({
    db: admin.firestore(),
    admin,
    now: Date.parse('2026-12-22T00:00:00.000Z'),
    searchPayments: async () => [{ id: 'pay-pending', status: 'pending' }]
  });

  assert.deepEqual(released, []);
  assert.equal(admin.db.read('pedidos', 'order-pending').status, 'reserved');
  assert.equal(admin.db.read('pedidos', 'order-pending').paymentId, 'pay-pending');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
});

test('expiry sweep continues after one reservation fails', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-ok': { nome: 'Saia', preco: 50, estoque: 0 } },
    pedidos: {
      'order-missing-product': {
        status: 'reserved',
        items: [{ id: 'sku-missing', quantity: 1, unit_price: 80 }],
        total: 80,
        reservedUntil: '2020-01-01T00:00:00.000Z'
      },
      'order-ok': {
        status: 'reserved',
        items: [{ id: 'sku-ok', quantity: 1, unit_price: 50 }],
        total: 50,
        reservedUntil: '2020-01-01T00:00:00.000Z'
      }
    }
  });

  const released = await releaseExpiredReservations({
    db: admin.firestore(),
    admin,
    now: Date.parse('2026-12-22T00:00:00.000Z'),
    searchPayments: async () => []
  });

  assert.equal(released.includes('order-ok'), true);
  assert.equal(admin.db.read('pedidos', 'order-ok').status, 'cancelled');
  assert.equal(admin.db.read('produtos', 'sku-ok').estoque, 1);
});

test('multi-item refund restocks every product', async () => {
  const admin = createMemoryAdmin({
    produtos: {
      'sku-1': { nome: 'Vestido', preco: 80, estoque: 0 },
      'sku-2': { nome: 'Saia', preco: 40, estoque: 1 }
    },
    pedidos: {
      'order-multi': {
        status: 'paid',
        paymentId: 'pay-multi',
        items: [
          { id: 'sku-1', quantity: 1, unit_price: 80 },
          { id: 'sku-2', quantity: 2, unit_price: 40 }
        ],
        total: 160,
        currency_id: 'BRL'
      }
    }
  });

  const result = await applyPaymentUpdate({
    db: admin.firestore(),
    admin,
    payment: {
      id: 'pay-multi',
      status: 'refunded',
      live_mode: false,
      currency_id: 'BRL',
      transaction_amount: 160,
      transaction_amount_refunded: 160,
      external_reference: 'order-multi'
    }
  });

  assert.equal(result.status, 'refunded');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
  assert.equal(admin.db.read('produtos', 'sku-2').estoque, 3);
});

test('later approved payment can capture a reserved order bound to an earlier attempt', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-retry-pay': {
        status: 'reserved',
        paymentId: 'pay-pending',
        lastPaymentStatus: 'pending',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        currency_id: 'BRL'
      }
    }
  });

  const result = await applyPaymentUpdate({
    db: admin.firestore(),
    admin,
    payment: {
      id: 'pay-approved-later',
      status: 'approved',
      live_mode: false,
      currency_id: 'BRL',
      transaction_amount: 80,
      external_reference: 'order-retry-pay'
    }
  });

  assert.equal(result.status, 'paid');
  assert.equal(admin.db.read('pedidos', 'order-retry-pay').paymentId, 'pay-approved-later');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
});

test('bound reserved orders are reconciled when the payment later cancels or approves', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-bound': {
        status: 'reserved',
        paymentId: 'pay-bound',
        lastPaymentStatus: 'pending',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        reservedUntil: '2020-01-01T00:00:00.000Z'
      }
    }
  });

  const released = await releaseExpiredReservations({
    db: admin.firestore(),
    admin,
    now: Date.parse('2026-12-22T00:00:00.000Z'),
    searchPayments: async () => [{ id: 'pay-bound', status: 'cancelled', transaction_amount: 80, currency_id: 'BRL', live_mode: false }]
  });

  assert.deepEqual(released, ['order-bound']);
  assert.equal(admin.db.read('pedidos', 'order-bound').status, 'cancelled');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 2);
});

test('a different approved payment cannot claim a paid_unfulfilled order', async () => {
  const admin = createMemoryAdmin({
    produtos: { 'sku-1': { nome: 'Vestido', preco: 80, estoque: 1 } },
    pedidos: {
      'order-6': {
        status: 'paid_unfulfilled',
        paymentId: 'pay-original',
        items: [{ id: 'sku-1', quantity: 1, unit_price: 80 }],
        total: 80,
        currency_id: 'BRL'
      }
    }
  });

  const result = await applyPaymentUpdate({
    db: admin.firestore(),
    admin,
    payment: {
      id: 'pay-other',
      status: 'approved',
      live_mode: false,
      currency_id: 'BRL',
      transaction_amount: 80,
      external_reference: 'order-6'
    }
  });

  assert.equal(result.reason, 'payment_mismatch');
  assert.equal(admin.db.read('pedidos', 'order-6').status, 'paid_unfulfilled');
  assert.equal(admin.db.read('pedidos', 'order-6').paymentId, 'pay-original');
  assert.equal(admin.db.read('produtos', 'sku-1').estoque, 1);
});
