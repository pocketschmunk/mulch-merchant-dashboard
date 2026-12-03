# Shopify privacy request operations

This runbook prepares the existing server-only privacy process. It does not configure monitoring, assign a named operator, export customer data, send a response or mark a request fulfilled. Before merchant production use, Mulch must assign a responsible operator and arrange access to an authorized server environment and a private delivery channel. The merchant’s Shopify privacy workflow must supply the recipient context; Mulch’s read-only connector deliberately does not retain customer contact details.

## Review the queue

Use only the confirmed merchant-dashboard database in the authorized operator environment. Load its existing database and Shopify encryption key through the protected runtime environment; never copy them into source, chat, logs or a command line. Do not change the encryption key. The sandbox queue and frozen test payment are separate.

From the repository root, the existing tool requires `PROCESS_SHOPIFY_PRIVACY=yes`. General canonical merchant domains additionally require both deployed flags `SHOPIFY_MERCHANT_APPS_ENABLED=yes` and `SHOPIFY_ALLOWED_SHOPS=paid-owned`; otherwise it permits only the existing test domain.

```sh
PROCESS_SHOPIFY_PRIVACY=yes node tools/shopify-privacy.mjs pending
```

The tool lists at most 100 earliest pending requests with binding, deadline and export-count metadata. It sends nothing. A full 100-result response is not evidence that the complete queue was reviewed: the current CLI has no pagination. Resolve the earliest obligations and re-list; escalate a large backlog rather than assuming later requests do not exist. Check the recorded deadline, including already-overdue entries. The current implementation records a 30-day deadline; this is an operational deadline, not a promise that other applicable requirements are satisfied.

For each request, verify its exact source, queue UUID, canonical shop domain, Shopify Shop GID, store UUID or NULL/unbound status and request ID. Do not attach an unbound request to a convenient store or use another merchant’s account. A successful webhook response means durable receipt and queueing, not completed delivery.

## Prepare and deliver the response

Use the exact scope from the pending record. The examples contain placeholders, not real merchant identifiers. The output path must be new, absolute, private and outside source, public/static directories, downloads shared with others, logs and public storage.

```sh
PROCESS_SHOPIFY_PRIVACY=yes node tools/shopify-privacy.mjs export \
  --id 'QUEUE_UUID' --shop 'EXACT_CANONICAL_DOMAIN.myshopify.com' \
  --shop-id 'gid://shopify/Shop/SHOP_NUMBER' --store 'STORE_UUID_OR_unbound' \
  --output '/private/operator-directory/new-request-export.json'
```

Export creates an exclusive mode-0600 file and leaves the request pending. It contains only captured matching snapshot records and their source/window/truncation evidence. It does not fetch older orders, customer profiles or missing provider data. An empty export is not proof that Shopify holds no other customer information. Purged requests may have no export but still need an appropriate authorized response. Coordinate the request through the merchant/Shopify privacy process; never invent a recipient or send an export to an unverified email.

Record actual delivery through that authorized process before using the fulfillment command. Keep only the minimum approved operational record of scope, delivery time and outcome; do not place raw exports, bank/identity information or credentials in notes.

```sh
PROCESS_SHOPIFY_PRIVACY=yes node tools/shopify-privacy.mjs fulfill \
  --id 'QUEUE_UUID' --shop 'EXACT_CANONICAL_DOMAIN.myshopify.com' \
  --shop-id 'gid://shopify/Shop/SHOP_NUMBER' --store 'STORE_UUID_OR_unbound' \
  --delivery-confirmed
```

This records the operator’s explicit delivery confirmation and removes the queued encrypted export. It does not deliver anything itself. Never run it merely because an export was created, a webhook succeeded, a shop uninstalled or records were purged.

## Errors, erasure and operator-held copies

On a busy operation, incorrect binding, unavailable schema/key, purged export or ambiguous result, stop and reconcile read-only before repeating a mutation. Do not reset a request, replace its binding or regenerate erased data. A failed delivery stays pending. The encrypted database queue and all caller-held copies have separate lifecycles.

Delete the private operator-created file promptly after authorized delivery using the environment’s approved data-removal procedure. Coordinate any subsequent erasure request to remove remaining operator-held copies as well: the server cannot erase exports already copied out of its database. Keep the original encryption key available for retained suppression and pending obligations across uninstall/reconnect; changing it is not a recovery shortcut.

See [Shopify integration](SHOPIFY-INTEGRATION.md) for the implemented signed webhook, suppression and export boundaries. This process is manual; unattended alerts or automatic fulfillment require a separate approved automation design.
