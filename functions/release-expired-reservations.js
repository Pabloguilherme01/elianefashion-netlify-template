const { getAdmin } = require('./_firebase');
const { getRuntime } = require('./_runtime');
const { releaseExpiredReservations } = require('./_payments');

exports.handler = async () => {
  try {
    const runtime = getRuntime();
    const admin = runtime.getAdmin ? runtime.getAdmin() : getAdmin();
    const released = await releaseExpiredReservations({
      db: admin.firestore(),
      admin,
      now: runtime.now(),
      searchPayments: runtime.searchPayments,
      getPayment: runtime.getPayment
    });
    return { statusCode: 200, body: JSON.stringify({ released }) };
  } catch {
    return { statusCode: 500, body: JSON.stringify({ error: 'Não foi possível liberar reservas expiradas' }) };
  }
};
