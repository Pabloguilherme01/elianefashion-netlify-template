const { WebhookSignatureValidator, InvalidWebhookSignatureError } = require('mercadopago');
const { assertSandboxPaymentsEnabled } = require('./_legacy-guard');
const { getRuntime } = require('./_runtime');
const { headerValue, queryValue, applyPaymentUpdate } = require('./_payments');

function parseBody(event) {
  if (!event.body) return {};
  try {
    return JSON.parse(event.body);
  } catch {
    throw Object.assign(new Error('INVALID_BODY'), { statusCode: 400 });
  }
}

function createHandler() {
  return async (event) => {
    if (event.httpMethod !== 'POST') {
      return { statusCode: 405, headers: { Allow: 'POST' }, body: JSON.stringify({ error: 'Método não permitido' }) };
    }

    try {
      assertSandboxPaymentsEnabled();
      const body = parseBody(event);
      const dataId = queryValue(event, 'data.id') || body?.data?.id;
      const topic = queryValue(event, 'type') || queryValue(event, 'topic') || body.type || body.topic;

      try {
        WebhookSignatureValidator.validate({
          xSignature: headerValue(event, 'x-signature'),
          xRequestId: headerValue(event, 'x-request-id'),
          dataId: dataId == null ? dataId : String(dataId),
          secret: process.env.MP_WEBHOOK_SECRET,
          toleranceSeconds: 300,
          now: getRuntime().now
        });
      } catch (error) {
        if (error instanceof InvalidWebhookSignatureError) {
          return { statusCode: 401, body: JSON.stringify({ error: 'Assinatura inválida' }) };
        }
        throw error;
      }

      if (topic && topic !== 'payment') {
        return { statusCode: 200, body: JSON.stringify({ ignored: true, reason: 'unsupported_topic' }) };
      }
      if (!dataId) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Notificação sem identificador' }) };
      }

      const runtime = getRuntime();
      const payment = await runtime.getPayment(String(dataId));
      if (!payment || String(payment.id) !== String(dataId)) {
        return { statusCode: 503, body: JSON.stringify({ error: 'Pagamento indisponível para confirmação' }) };
      }

      const admin = runtime.getAdmin();
      const result = await applyPaymentUpdate({ db: admin.firestore(), admin, payment });
      if (result.retry) {
        return { statusCode: 503, body: JSON.stringify({ error: 'Pedido ainda não disponível' }) };
      }
      return { statusCode: 200, body: JSON.stringify(result) };
    } catch (error) {
      if (error.statusCode === 503) {
        return {
          statusCode: 503,
          body: JSON.stringify({
            error: 'Pagamentos do template legado permanecem desativados até homologação em sandbox'
          })
        };
      }
      if (error.statusCode === 400) {
        return { statusCode: 400, body: JSON.stringify({ error: 'Notificação inválida' }) };
      }
      return { statusCode: 500, body: JSON.stringify({ error: 'Não foi possível processar a notificação' }) };
    }
  };
}

exports.handler = createHandler();
exports.createHandler = createHandler;
