// Explicit one-time deployment entry point ONLY. Normal startup never imports it.
// A Node-only command avoids Render Docker-command shell quoting ambiguity.
process.env.APPLY_MULCH_SHOPIFY_SCHEMA = 'yes';
await import('./migrate-shopify.mjs');
delete process.env.APPLY_MULCH_SHOPIFY_SCHEMA;
await import('../server/src/start.js');
