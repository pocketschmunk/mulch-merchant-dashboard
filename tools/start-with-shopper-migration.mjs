import { applyShopperSchema } from './migrate-shopper-checkout.mjs';
const SERVICE_ID = 'srv-dc3mffl9el5s738v1960';
try {
  if (process.env.RENDER_SERVICE_ID !== SERVICE_ID) throw new Error('The one-use shopper installer is restricted to the confirmed existing dashboard service.');
  const result = await applyShopperSchema({ env: { ...process.env, APPLY_MULCH_SHOPPER_SCHEMA: 'yes' } });
  console.log(`Explicit additive shopper schema version ${result.version} installed. Payment activation is unchanged.`);
  await import('../server/src/start.js');
} catch {
  console.error('The explicit shopper installation/startup did not complete. No provider action was made; reconcile installation before retrying.');
  process.exitCode = 1;
}
