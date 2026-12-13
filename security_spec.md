# Sunmedx Email — Security Specification & Dirty Dozen TDD

## 1. Data Invariants
1. **Owner-Isolated Private Collections**: Every `/users/{uid}` document and subcollection (`domains`, `messages`, `calendarEvents`, `driveFiles`) is strictly readable and writable only by the verified owner (`request.auth.uid == uid` and `request.auth.token.email_verified == true`).
2. **PII Isolation on Public Booking Links**: `/bookingProfiles/{slug}` contains zero email/phone PII. `/bookingProfiles/{slug}/bookings/{bookingId}` (which contains `guestEmail` and `guestName`) is never readable or listable by unauthenticated or non-owner users; only `/bookingProfiles/{slug}/busySlots/{slotId}` (time slot only) is readable by guests.
3. **Atomic Booking + BusySlot Sync**: Public guest booking creation must atomically create both `bookings/{bookingId}` and `busySlots/{bookingId}` in a single batch (`existsAfter`), bound to an active `bookingProfiles/{slug}` whose `ownerUid` matches `incoming().ownerUid`.
4. **Immutable Ownership & Temporal Integrity**: `ownerUid`, `uid`, `slug`, and `createdAt` cannot be modified after creation, and `createdAt`/`updatedAt` must equal `request.time`.
5. **Strict Schema & Size Bounds**: Every write validates `keys().hasAll(...)` + `keys().hasOnly(...)` on create, `affectedKeys().hasOnly(...)` on update, string `.size()` bounds, regex IDs (`^[a-zA-Z0-9_\-]+$`), and bounded arrays (`<= 5` attachments, `<= 7` workingDays).

## 2. The "Dirty Dozen" Payloads (All Must Return PERMISSION_DENIED)
1. **Cross-Tenant Mail Read**: User B attempts `get` on `/users/userA/messages/msg1`.
2. **Unverified Email Write**: User A with `email_verified: false` attempts `create` on `/users/userA/messages/msg1`.
3. **UID Spoofing on Message Create**: User A creates `/users/userA/messages/msg2` with `ownerUid: "userB"`.
4. **Shadow Field Injection (Ghost Field)**: User A creates `/users/userA/messages/msg3` including extra field `isAdmin: true`.
5. **ID Poisoning**: User A attempts `create` at `/users/userA/messages/bad$id!with*invalid` or a >128-char ID.
6. **Oversized Body DoS**: User A writes a `bodyText` string > 50,000 chars or `subject` > 240 chars.
7. **Unbounded Attachment Array**: User A writes `attachmentNames` with 12 elements or non-string first element `[123]`.
8. **Fake Timestamp Injection**: User A creates a calendar event with backdated `createdAt` (`!= request.time`).
9. **Immutable Owner Mutation**: User A updates `/users/userA/calendarEvents/evt1` trying to change `ownerUid` or `createdAt`.
10. **Guest PII Scraping on Bookings**: Unauthenticated guest or User B attempts `list` or `get` on `/bookingProfiles/dr-chen/bookings`.
11. **Orphan / Desynced Booking Write**: Guest creates `/bookingProfiles/dr-chen/bookings/b1` without atomically creating `/busySlots/b1`, or targets an inactive booking profile.
12. **Public Share Enumeration**: Unauthenticated user attempts `list` on `/publicShares` or reads an inactive share (`isActive: false`).
13. **Gateway Catalog Unauthorized Mutation**: Non-admin or unverified user attempts `create` or `update` on `/gatewayCatalog/default`, or writes invalid currency/price bounds.
14. **Paid Booking Deposit Bypass**: Guest creates `/bookingProfiles/{slug}/bookings/{bookingId}` when `depositEnabled == true` without `paymentStatus: 'paid'` and a valid `paymentReference`.

