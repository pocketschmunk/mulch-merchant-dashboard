# Shopify walkthrough screenshots

The walkthrough is opened by the existing `#shopify-app-setup` instruction link. It intentionally ships with screenshot placeholders. No screenshot downloads or image requests occur for empty registry entries.

To add an approved image later, copy a PNG, JPEG or WebP into `client/public/onboarding/shopify/` and add its step ID to `client/src/lib/shopify-walkthrough-images.ts`:

```ts
export const SHOPIFY_WALKTHROUGH_SCREENSHOTS = {
  'copy-connector-files': {
    src: '/onboarding/shopify/copy-connector-files.png',
    alt: 'Unpublished Shopify theme code editor showing the Mulch asset and snippet folders',
  },
};
```

The exported registry is typed as `Record<string, { src: string; alt: string }>`; preserve that annotation when editing. The interface displays the image, caption and enlargement control automatically. Only local `/onboarding/shopify/` image paths are accepted. A failed image falls back to the placeholder rather than showing a broken image.

## Current screenshot slots

- `dedicated-app`: the dedicated app in the correct store organization.
- `app-version`: version creation and Embedded app OFF.
- `app-urls`: application and redirect URL fields.
- `customer-data-access`: the same app's Settings → Customer data use screen showing Level 1: Customer data and Request access, followed by granted-access evidence when available. Selected is not approval. Level 2 customer fields are not required for the product/order snapshot import; do not imply that selecting all fields is necessary.
- `fee-policy`: fee-policy consent in Mulch Payments.
- `refresh-payments`: verification controls, with personal information hidden.
- `duplicate-theme`: the unpublished duplicate theme.
- `copy-connector-files`: exact asset and snippet paths in Edit code.
- `replace-checkout-controls`: reviewed checkout-control replacement and actual form ID.

Use real, current screenshots from an approved test theme or owner-supplied images. Redact API secrets, access tokens, identity and bank details, customer data and private authorization URLs. Do not fabricate Shopify interfaces or publish/edit a live theme to obtain screenshots.

Theme code locations vary. The connector installation is the two files and cart-control replacement documented in the selected store’s ZIP `INSTALL.md`, not a generic injection into `layout/theme.liquid`. Use the exact render code with the correct form ID for the illustrated theme. Do not imply that a downloaded connector, picture or completed walkthrough activates payments or proves connection, order completion or launch approval.
