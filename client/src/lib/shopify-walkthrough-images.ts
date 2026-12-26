// Add approved screenshots containing no credentials after copying them into
// client/public/onboarding/shopify/. Keys are walkthrough step IDs.
// Empty entries render intentional placeholders, with no image request.
export const SHOPIFY_WALKTHROUGH_SCREENSHOTS: Record<string, { src: string; alt: string }> = {
  'replace-checkout-controls': {
    src: '/onboarding/shopify/checkout-script-placement.webp',
    alt: 'Cropped theme.liquid code showing the Mulch checkout script between content_for_header and the closing head tag.',
  },
};
