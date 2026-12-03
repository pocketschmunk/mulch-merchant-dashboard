// Initial typo recovery only. Never transfer an established Shopify identity,
// release an entitlement, delete evidence or trust a browser readiness claim.
const CORE_TABLES = Object.freeze([
  'mulch_schema_migrations', 'mulch_shopify_connections', 'mulch_shopify_oauth_states',
  'mulch_app_resources', 'mulch_app_consents', 'mulch_app_attestations',
  'mulch_app_products', 'mulch_app_audit', 'mulch_fee_stores',
]);
const OPTIONAL_HISTORY_TABLES = Object.freeze([
  'mulch_sandbox_customer_checkouts', 'mulch_sandbox_cart_quotes', 'mulch_sandbox_cart_checkouts',
]);
const unavailable = shopDomain => ({
  canCorrectDomain: false, shopDomain, reason: 'schema_unavailable',
  message: 'Domain correction is unavailable until the onboarding history checks are installed.',
});

export async function storeOnboardingState(client, row) {
  const relations = await client.query(`SELECT name,to_regclass(name) IS NOT NULL AS installed
    FROM unnest($1::text[]) AS name`, [[...CORE_TABLES, ...OPTIONAL_HISTORY_TABLES]]);
  const installed = new Set(relations.rows.filter(item => item.installed).map(item => item.name));
  if (CORE_TABLES.some(name => !installed.has(name))) return unavailable(row.shop_domain);
  const versions = (await client.query('SELECT version FROM mulch_schema_migrations WHERE version=3')).rows;
  if (!versions.some(item => item.version === 3)) return unavailable(row.shop_domain);

  // Production requires only its existing schema (through migration 3). Optional
  // history is inspected if present, never installed or made a runtime dependency.
  // Identifiers come only from these fixed lists, never from browser input.
  // Even expired authorization, disconnected tombstones and deleted drafts block.
  const history = [
    'EXISTS(SELECT 1 FROM mulch_shopify_connections WHERE store_id=$1::uuid OR shop_domain=$2)',
    'EXISTS(SELECT 1 FROM mulch_shopify_oauth_states WHERE store_id=$1::uuid OR shop_domain=$2)',
    ...CORE_TABLES.filter(name => !['mulch_schema_migrations', 'mulch_shopify_connections', 'mulch_shopify_oauth_states', 'mulch_app_audit', 'mulch_fee_stores'].includes(name))
      .map(name => `EXISTS(SELECT 1 FROM ${name} WHERE store_id=$1::uuid)`),
    "EXISTS(SELECT 1 FROM mulch_app_audit WHERE store_id=$1::uuid AND action NOT IN ('store.created','store.domain_corrected'))",
    'EXISTS(SELECT 1 FROM mulch_fee_stores WHERE id=$1::text OR shop_domain=$2)',
    ...OPTIONAL_HISTORY_TABLES.filter(name => installed.has(name)).map(name => `EXISTS(SELECT 1 FROM ${name} WHERE store_id=$1::uuid)`),
  ];
  const used = (await client.query(`SELECT (${history.join(' OR ')}) AS used`, [row.id, row.shop_domain])).rows[0]?.used;
  if (used !== false) return {
    canCorrectDomain: false, shopDomain: row.shop_domain, reason: 'store_in_use',
    message: 'This store has connection or setup history. Its domain cannot be reassigned here.',
  };
  return {
    canCorrectDomain: true, shopDomain: row.shop_domain, reason: 'unused_onboarding',
    message: 'You may correct a typo before any Shopify authorization or store setup. Your paid membership stays bound to this same store.',
  };
}
