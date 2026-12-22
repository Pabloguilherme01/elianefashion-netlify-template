function fail(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = message;
  return error;
}

function isSandboxAccessToken(token) {
  return typeof token === 'string' && token.startsWith('TEST-');
}

function assertSandboxPaymentsEnabled() {
  if (process.env.LEGACY_PAYMENTS_HOMOLOGATION !== 'sandbox') {
    throw fail('PAYMENTS_DISABLED', 503);
  }
  if (!process.env.MP_WEBHOOK_SECRET) {
    throw fail('WEBHOOK_SECRET_MISSING', 503);
  }
  if (!isSandboxAccessToken(process.env.MP_ACCESS_TOKEN)) {
    throw fail('LIVE_CREDENTIALS_REFUSED', 503);
  }
  if (!process.env.URL_BASE) {
    throw fail('SERVER_CONFIG', 503);
  }
}

module.exports = {
  assertSandboxPaymentsEnabled,
  isSandboxAccessToken
};
