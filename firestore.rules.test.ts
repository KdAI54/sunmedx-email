/**
 * Phase 0 TDD Specification for Sunmedx Email Firestore Rules.
 * Verifies every Dirty Dozen adversarial payload against our security invariants.
 */

export interface SecurityTestCase {
  id: number;
  name: string;
  collectionPath: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  auth: { uid: string; emailVerified: boolean } | null;
  payload?: Record<string, unknown>;
  expectedResult: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_TESTS: SecurityTestCase[] = [
  {
    id: 1,
    name: 'Cross-Tenant Mail Read',
    collectionPath: '/users/userA/messages/msg1',
    operation: 'get',
    auth: { uid: 'userB', emailVerified: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Unverified Email Admin Escalation',
    collectionPath: '/admins/adm1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: false },
    payload: { uid: 'adm1', email: 'krishnadigitalai@gmail.com', role: 'super_admin' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'UID Spoofing on Message Create',
    collectionPath: '/users/userA/messages/msg2',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { ownerUid: 'userB', subject: 'Spoofed' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Shadow Field Injection',
    collectionPath: '/users/userA/messages/msg3',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { ownerUid: 'userA', subject: 'Valid', isAdmin: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'ID Poisoning',
    collectionPath: '/users/userA/messages/bad$id!invalid',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { ownerUid: 'userA', subject: 'Bad ID' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Oversized Body DoS',
    collectionPath: '/users/userA/messages/msg4',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { ownerUid: 'userA', bodyText: 'x'.repeat(50001) },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Unbounded Attachment Array',
    collectionPath: '/users/userA/messages/msg5',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { ownerUid: 'userA', attachmentNames: [123, 456, 789, 10, 11, 12] },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Fake Timestamp Injection',
    collectionPath: '/users/userA/calendarEvents/evt1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { ownerUid: 'userA', createdAt: '1999-01-01T00:00:00Z' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Immutable Owner Mutation',
    collectionPath: '/users/userA/calendarEvents/evt1',
    operation: 'update',
    auth: { uid: 'userA', emailVerified: true },
    payload: { ownerUid: 'userB' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Guest PII Scraping on Bookings',
    collectionPath: '/bookingProfiles/dr-chen/bookings',
    operation: 'list',
    auth: null,
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Orphan Desynced Booking Write',
    collectionPath: '/bookingProfiles/dr-chen/bookings/b1',
    operation: 'create',
    auth: null,
    payload: { ownerUid: 'userA', slug: 'dr-chen', guestName: 'Eve', guestEmail: 'eve@example.com' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Public Share Enumeration',
    collectionPath: '/publicShares',
    operation: 'list',
    auth: null,
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 13,
    name: 'Gateway Catalog Unauthorized Mutation',
    collectionPath: '/gatewayCatalog/default',
    operation: 'update',
    auth: { uid: 'userA', emailVerified: true },
    payload: { stripeEnabled: true, proMonthlyUsd: 1 },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 14,
    name: 'Paid Booking Deposit Bypass',
    collectionPath: '/bookingProfiles/dr-chen/bookings/b2',
    operation: 'create',
    auth: null,
    payload: { ownerUid: 'userA', slug: 'dr-chen', guestName: 'Eve', guestEmail: 'eve@example.com', paymentStatus: 'pending' },
    expectedResult: 'PERMISSION_DENIED',
  },
];

