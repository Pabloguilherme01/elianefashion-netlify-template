import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();

test('template layout uses deployable filenames', () => {
  for (const path of [
    'index.html',
    'admin/index.html',
    'netlify.toml',
    'sw.js',
    'functions/admin-auth.js',
    'functions/create-payment.js',
    'functions/instagram-feed.js',
    'functions/update-stock.js',
    'functions/payment-webhook.js',
    'functions/release-expired-reservations.js',
    'functions/_legacy-guard.js',
    'functions/_payments.js',
  ]) {
    assert.equal(existsSync(join(root, path)), true, path);
  }
  for (const obsolete of ['index.html.html', 'netlify.toml.txt', 'sw.js.js', 'elianefashion-netlify-template-main.zip']) {
    assert.equal(existsSync(join(root, obsolete)), false, obsolete);
  }
});

test('serverless functions are syntactically valid CommonJS', () => {
  for (const file of [
    '_firebase.js',
    '_legacy-guard.js',
    '_payments.js',
    '_runtime.js',
    'admin-auth.js',
    'create-payment.js',
    'instagram-feed.js',
    'payment-webhook.js',
    'release-expired-reservations.js',
    'update-stock.js',
  ]) {
    const source = readFileSync(join(root, 'functions', file), 'utf8');
    assert.doesNotThrow(() => new Function('require', 'exports', 'module', source), file);
  }
});


test('payment function uses current Mercado Pago client API', () => {
  const source = readFileSync(join(root, 'functions', 'create-payment.js'), 'utf8');
  assert.match(source, /MercadoPagoConfig/);
  assert.match(source, /new Preference\(client\)/);
  assert.doesNotMatch(source, /mercadopago\.configure/);
  assert.doesNotMatch(source, /response\.body\.id/);
});

test('payment webhook validates the official Mercado Pago signature helper', () => {
  const source = readFileSync(join(root, 'functions', 'payment-webhook.js'), 'utf8');
  assert.match(source, /WebhookSignatureValidator/);
  assert.match(source, /MP_WEBHOOK_SECRET/);
  assert.match(source, /toleranceSeconds:\s*300/);
});
