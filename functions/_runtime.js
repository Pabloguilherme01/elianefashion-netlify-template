const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');
const { getAdmin } = require('./_firebase');

const defaultRuntime = {
  getAdmin,
  async createPreference(body) {
    const client = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
    const preference = new Preference(client);
    return preference.create({ body });
  },
  async getPayment(id) {
    const client = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
    const payment = new Payment(client);
    return payment.get({ id });
  },
  async searchPayments(externalReference) {
    const client = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
    const payment = new Payment(client);
    const result = await payment.search({ options: { external_reference: externalReference } });
    return result.results || [];
  },
  now: () => Date.now(),
  randomId: () => require('crypto').randomUUID()
};

let runtime = { ...defaultRuntime };

function getRuntime() {
  return runtime;
}

function setRuntime(overrides) {
  runtime = { ...defaultRuntime, ...overrides };
}

function resetRuntime() {
  runtime = { ...defaultRuntime };
}

module.exports = { getRuntime, setRuntime, resetRuntime };
