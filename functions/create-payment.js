const { MercadoPagoConfig, Preference } = require('mercadopago');
const { assertSandboxPaymentsEnabled } = require('./_legacy-guard');
const { getRuntime } = require('./_runtime');
const {
  parseItems,
  notificationUrl,
  reserveOrder,
  releaseReservation,
  releaseExpiredReservations,
  attachPreference
} = require('./_payments');

async function createPreference(body) {
  const runtime = getRuntime();
  if (runtime.createPreference) {
    return runtime.createPreference(body);
  }
  const client = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
  const preference = new Preference(client);
  return preference.create({ body });
}

function createHandler() {
  return async (event) => {
    if (event.httpMethod !== 'POST') {
      return { statusCode: 405, headers: { Allow: 'POST' }, body: JSON.stringify({ error: 'Método não permitido' }) };
    }

    try {
      assertSandboxPaymentsEnabled();
      const requested = parseItems(event);
      const runtime = getRuntime();
      const admin = runtime.getAdmin();
      const db = admin.firestore();
      const orderId = runtime.randomId();

      try {
        await releaseExpiredReservations({
          db,
          admin,
          now: runtime.now(),
          searchPayments: runtime.searchPayments,
          getPayment: runtime.getPayment
        });
      } catch {
        // Checkout continues even if the expiry sweep cannot finish.
      }
      const reserved = await reserveOrder({ db, admin, orderId, requested, now: runtime.now() });

      try {
        const response = await createPreference({
          items: reserved.items.map(({ title, quantity, unit_price, currency_id }) => ({
            title, quantity, unit_price, currency_id
          })),
          external_reference: orderId,
          notification_url: notificationUrl(),
          expires: true,
          expiration_date_to: reserved.reservedUntil,
          back_urls: {
            success: `${process.env.URL_BASE}/?success=true`,
            failure: `${process.env.URL_BASE}/?failure=true`
          },
          auto_return: 'approved'
        });

        await attachPreference({ db, orderId, preferenceId: response.id });
        return { statusCode: 200, body: JSON.stringify({ id: response.id, orderId }) };
      } catch (error) {
        await releaseReservation({ db, admin, orderId, reason: 'preference_failed' });
        throw error;
      }
    } catch (error) {
      if (error.statusCode === 503) {
        return {
          statusCode: 503,
          body: JSON.stringify({
            error: 'Pagamentos do template legado permanecem desativados até homologação em sandbox'
          })
        };
      }
      const clientError = ['INVALID_ITEMS', 'PRODUCT_NOT_FOUND', 'PRODUCT_UNAVAILABLE'].includes(error.message);
      return {
        statusCode: clientError ? 400 : 500,
        body: JSON.stringify({ error: clientError ? 'Itens inválidos ou indisponíveis' : 'Não foi possível criar o pagamento' })
      };
    }
  };
}

exports.handler = createHandler();
exports.createHandler = createHandler;
