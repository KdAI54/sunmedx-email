export type SubscriptionTier = 'starter' | 'pro' | 'team';
export type BillingCurrency = 'INR' | 'USD';

export interface PlanDefinition {
  id: SubscriptionTier;
  name: string;
  audience: string;
  priceMonthlyInr: number;
  priceMonthlyUsd: number;
  priceDisplay: string;
  priceUsdDisplay: string;
  billingCadence: string;
  maxMailboxes: number;
  maxCustomDomains: number;
  maxDriveBytes: number;
  driveLabel: string;
  relayPriority: string;
  highlights: string[];
}

export const PLAN_CATALOG: Record<SubscriptionTier, PlanDefinition> = {
  starter: {
    id: 'starter',
    name: 'Starter',
    audience: 'For individuals testing custom mail',
    priceMonthlyInr: 0,
    priceMonthlyUsd: 0,
    priceDisplay: 'Free',
    priceUsdDisplay: 'Free',
    billingCadence: 'Forever free',
    maxMailboxes: 1,
    maxCustomDomains: 0,
    maxDriveBytes: 500 * 1024 * 1024,
    driveLabel: '500 MB',
    relayPriority: 'Standard shared domain relay',
    highlights: [
      '1 isolated @mail.sunmedx.sbs mailbox',
      '500 MB Cloud Drive vault & share links',
      '1 public appointment booking link',
      'Inbox themes, custom labels & snooze',
    ],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    audience: 'For professionals & solo clinics',
    priceMonthlyInr: 499,
    priceMonthlyUsd: 9,
    priceDisplay: '₹499',
    priceUsdDisplay: '$9',
    billingCadence: 'per month',
    maxMailboxes: 5,
    maxCustomDomains: 1,
    maxDriveBytes: 10 * 1024 * 1024 * 1024,
    driveLabel: '10 GB',
    relayPriority: 'Custom domain DKIM/SPF & priority relay',
    highlights: [
      'Up to 5 isolated mailbox addresses',
      '1 custom domain (@yourcompany.com)',
      '10 GB Cloud Drive + Gemini AI Mail Copilot',
      'Paid booking deposits & white-label clinic portal',
    ],
  },
  team: {
    id: 'team',
    name: 'Team / Clinic',
    audience: 'For multi-seat teams & organizations',
    priceMonthlyInr: 1499,
    priceMonthlyUsd: 24,
    priceDisplay: '₹1,499',
    priceUsdDisplay: '$24',
    billingCadence: 'per month',
    maxMailboxes: 25,
    maxCustomDomains: 5,
    maxDriveBytes: 50 * 1024 * 1024 * 1024,
    driveLabel: '50 GB',
    relayPriority: 'Multi-domain enterprise relay & routing',
    highlights: [
      'Up to 25 isolated team mailboxes',
      'Up to 5 custom domains managed in one hub',
      '50 GB Cloud Drive + unlimited AI Triage & Drafts',
      'White-label portals, booking deposits & SLA',
    ],
  },
};

export function getPlanDefinition(tier?: string | null): PlanDefinition {
  if (tier === 'pro') return PLAN_CATALOG.pro;
  if (tier === 'team') return PLAN_CATALOG.team;
  return PLAN_CATALOG.starter;
}

export function formatPlanPrice(
  tier: SubscriptionTier,
  currency: BillingCurrency,
  overrides?: { proMonthlyInr?: number; teamMonthlyInr?: number; proMonthlyUsd?: number; teamMonthlyUsd?: number }
): string {
  if (tier === 'starter') return 'Free';
  const base = PLAN_CATALOG[tier];
  if (currency === 'USD') {
    const usd =
      tier === 'pro'
        ? (overrides?.proMonthlyUsd ?? base.priceMonthlyUsd)
        : (overrides?.teamMonthlyUsd ?? base.priceMonthlyUsd);
    return `$${usd.toLocaleString('en-US')}`;
  }
  const inr =
    tier === 'pro'
      ? (overrides?.proMonthlyInr ?? base.priceMonthlyInr)
      : (overrides?.teamMonthlyInr ?? base.priceMonthlyInr);
  return `₹${inr.toLocaleString('en-IN')}`;
}
