// Initial typo recovery only. Never transfer an established Shopify identity,
// release an entitlement, delete evidence or trust a browser readiness claim.
const CORE_TABLES = Object.freeze([
  'mulch_schema_migrations', 'mulch_shopify_connections', 'mulch_shopify_oauth_states',
  'mulch_app_resources', 'mulch_app_consents', 'mulch_app_attestations',
  'mulch_app_products', 'mulch_app_audit', 'mulch_fee_stores',
]);
const SANDBOX_TABLES = Object.freeze([
  'mulch_sandbox_customer_checkouts', 'mulch_sandbox_cart_quotes', 'mulch_sandbox_cart_checkouts',
]);
const unavailable = shopDomain => ({
  canCorrectDomain: false, shopDomain, reason: 'schema_unavailable',
  message: 'Domain correction is unavailable until the onboarding history checks are installed.',
});

export async function storeOnboardingState(client, row) {
  const relations = await client.query(`SELECT name,to_regclass(name) IS NOT NULL AS installed
    FROM unnest($1::text[]) AS name`, [[...CORE_TABLES, ...SANDBOX_TABLES]]);
  const installed = new Set(relations.rows.filter(item => item.installed).map(item => item.name));
  if (CORE_TABLES.some(name => !installed.has(name))) return unavailable(row.shop_domain);
  const versions = new Set((await client.query('SELECT version FROM mulch_schema_migrations WHERE version IN (3,4,5)')).rows.map(item => item.version));
  if (!versions.has(3) || (versions.has(4) && !installed.has(SANDBOX_TABLES[0]))
    || (versions.has(5) && SANDBOX_TABLES.slice(1).some(name => !installed.has(name)))) return unavailable(row.shop_domain);

  // Identifiers come only from the fixed allowlist above, never from input.
  // All existing history blocks recovery, including disconnected tombstones,
  // expired authorizations, deleted-draft audit events and unpaid test carts.
  const history = [
    ...CORE_TABLES.filter(name => !['mulch_schema_migrations', 'mulch_app_audit', 'mulch_fee_stores'].includes(name))
      .map(name => `EXISTS(SELECT 1 FROM ${name} WHERE store_id=$1::uuid)`),
    "EXISTS(SELECT 1 FROM mulch_app_audit WHERE store_id=$1::uuid AND action NOT IN ('store.created','store.domain_corrected'))",
    'EXISTS(SELECT 1 FROM mulch_fee_stores WHERE id=$1::text)',
    ...SANDBOX_TABLES.filter(name => installed.has(name)).map(name => `EXISTS(SELECT 1 FROM ${name} WHERE store_id=$1::uuid)`),
  ];
  const used = (await client.query(`SELECT (${history.join(' OR ')}) AS used`, [row.id])).rows[0]?.used;
  if (used !== false) return {
    canCorrectDomain: false, shopDomain: row.shop_domain, reason: 'store_in_use',
    message: 'This store has connection or setup history. Its domain cannot be reassigned here.',
  };
  return {
    canCorrectDomain: true, shopDomain: row.shop_domain, reason: 'unused_onboarding',
    message: 'You may correct a typo before any Shopify authorization or store setup. Your paid membership stays bound to this same store.',
  };
}
