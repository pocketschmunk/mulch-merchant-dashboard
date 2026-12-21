// Explicitly synthetic fixture identities, never runtime defaults. The default
// Node test runner marks its isolated test workers with NODE_TEST_CONTEXT.
export const TEST_ACCESS_IDENTITIES = Object.freeze({
  MULCH_OWNER_ADMIN_USER_ID: '00000000-0000-4000-8000-000000000010',
  MULCH_OWNER_ADMIN_EMAIL: 'owner-admin-fixture@example.invalid',
  MULCH_COMPLIMENTARY_USER_ID: '00000000-0000-4000-8000-000000000020',
  MULCH_COMPLIMENTARY_EMAIL: 'complimentary-fixture@example.invalid'
});

// Importing this file during ordinary execution does not configure exceptions,
// even with NODE_ENV=test. Production modules never import this test fixture.
if (process.env.NODE_TEST_CONTEXT === 'child-v8') {
  Object.assign(process.env, TEST_ACCESS_IDENTITIES);
}
