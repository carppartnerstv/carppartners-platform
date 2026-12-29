// =====================================================================
// Reconciliación de suscripciones cuyo `status` en nuestra BD no coincide
// con el estado real en Stripe — pasa cuando el webhook que debía avisarnos
// de un cambio (p. ej. incomplete -> active tras confirmar el primer pago)
// no llega o falla. Sin esto, el cliente se queda sin acceso en silencio
// hasta que escribe a soporte (ver incidencia real: un suscriptor pagó y
// Stripe activó su suscripción, pero el webhook de actualización no llegó
// y se quedó en 'incomplete' en nuestra BD, bloqueándole el acceso).
//
// Solo revisa suscripciones "vigentes" (period_end NULL o futuro) — las ya
// caducadas no afectan al acceso actual de nadie, no merece la pena gastar
// llamadas a la API de Stripe en ellas. Reutiliza upsertSubscriptionFromStripe
// (la misma función que usa el webhook) para que la corrección quede
// idéntica a si el webhook hubiera llegado bien, no un UPDATE a mano.
//
// Uso:
//   node scripts/bridge-stale-subscription-status.js            # dry-run
//   node scripts/bridge-stale-subscription-status.js --send      # escribe de verdad
// =====================================================================
import { pool, query, closePool } from '../backend/src/config/db.js';
import { stripe } from '../backend/src/services/stripe.js';
import { upsertSubscriptionFromStripe } from '../backend/src/services/subscriptions.js';

const SEND = process.argv.includes('--send');

async function main() {
  const { rows } = await query(
    `SELECT s.stripe_sub_id, s.status AS db_status, u.email
       FROM subscriptions s
       JOIN users u ON u.id = s.user_id
      WHERE s.source = 'stripe'
        AND s.stripe_sub_id IS NOT NULL
        AND (s.period_end IS NULL OR s.period_end > now())
      ORDER BY u.email`,
  );

  console.log(`Revisando ${rows.length} suscripción(es) vigente(s) de Stripe…`);
  console.log(SEND ? '*** MODO ESCRITURA REAL (--send) ***' : 'Modo DRY-RUN (no se escribe nada — usa --send para escribir de verdad)');

  let mismatched = 0;
  let fixed = 0;
  let failed = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    try {
      const sub = await stripe.subscriptions.retrieve(r.stripe_sub_id);
      if (sub.status === r.db_status) continue;

      mismatched++;
      console.log(`[${i + 1}/${rows.length}] ${r.email} (${r.stripe_sub_id}): BD=${r.db_status} -> Stripe=${sub.status}${SEND ? '' : ' (dry-run)'}`);

      if (SEND) {
        await upsertSubscriptionFromStripe(sub);
        fixed++;
      }
    } catch (err) {
      failed++;
      console.log(`[${i + 1}/${rows.length}] ${r.email} (${r.stripe_sub_id}) — FALLO: ${err.message}`);
    }
  }

  console.log(`\n--- Resumen ---`);
  console.log(`Desajustes encontrados: ${mismatched}`);
  console.log(`Corregidos: ${fixed}${SEND ? '' : ' (dry-run, nada escrito)'}`);
  console.log(`Fallidos: ${failed}`);

  await closePool();
}

main().catch(async (err) => {
  console.error('Error inesperado:', err);
  await pool.end().catch(() => {});
  process.exit(1);
});
