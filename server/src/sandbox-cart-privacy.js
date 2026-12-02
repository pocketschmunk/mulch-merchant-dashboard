import { uuid } from './security.js';

// Called inside the signed shop/redact transaction and the existing per-shop lock.
// Keep only opaque binding/provider IDs and permanent write intent; never delete
// the replay ledger or allow a redacted capability to project quote/order data.
export async function redactSandboxCartData(client, storeId) {
  uuid(storeId);
  await client.query(`UPDATE mulch_sandbox_cart_quotes SET quote_ciphertext='redacted',redacted_at=clock_timestamp()
    WHERE store_id=$1 AND redacted_at IS NULL`, [storeId]);
  await client.query(`UPDATE mulch_sandbox_cart_checkouts SET cart_input_ciphertext=NULL,purchase_url=NULL,
    order_data=CASE WHEN order_data IS NULL THEN NULL ELSE '{"test":true,"redacted":true}'::jsonb END,
    safe_message='Sandbox cart data was erased by the signed shop privacy request.',redacted_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE store_id=$1 AND redacted_at IS NULL`, [storeId]);
}
