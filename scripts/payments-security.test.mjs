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
