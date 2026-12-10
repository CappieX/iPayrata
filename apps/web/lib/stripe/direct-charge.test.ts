import { describe, expect, it, vi } from 'vitest';

import { FinancialInvariantError } from '@payrata/payments';
import type { Currency } from '@payrata/shared';
import type Stripe from 'stripe';

import { createDirectCharge, directChargeTransactionStatus } from './direct-charge';

/**
 * Direct Charge (Track 1) — unit tests against a mocked SDK.
 *
 * The money-safety properties proven here are the ones the platform's revenue
 * and the merchant's settlement depend on: the charge is created *on the
 * merchant's connected account* (the `{ stripeAccount }` request option, not the
 * platform account), and Payrata's cut is carried as `application_fee_amount`
 * rather than moved afterwards. Both are asserted against the actual SDK call.
 */

const STRIPE_ACCOUNT_ID = 'acct_test_merchant_1';

interface FakeStripe {
  stripe: Stripe;
  paymentIntents: { create: ReturnType<typeof vi.fn> };
}

function fakeStripe(overrides: Partial<Stripe.PaymentIntent> = {}): FakeStripe {
  const intent = {
    id: 'pi_test_1',
    object: 'payment_intent',
    status: 'requires_payment_method',
    amount: 10_000,
    currency: 'eur',
    application_fee_amount: 200,
    client_secret: 'pi_test_1_secret',
    ...overrides,
  } as unknown as Stripe.PaymentIntent;
  const paymentIntents = { create: vi.fn(async () => intent) };
  return { stripe: { paymentIntents } as unknown as Stripe, paymentIntents };
}

function chargeInput(overrides: Partial<Parameters<typeof createDirectCharge>[1]> = {}) {
  return {
    stripeAccountId: STRIPE_ACCOUNT_ID,
    amountMinor: 10_000,
    currency: 'EUR' as Currency,
    applicationFeeMinor: 200,
    environment: 'sandbox' as const,
    ...overrides,
  };
}

describe('createDirectCharge', () => {
  it('creates the intent on the connected account with the application fee', async () => {
    const fake = fakeStripe();

    const result = await createDirectCharge({ stripe: fake.stripe }, chargeInput());

    expect(fake.paymentIntents.create).toHaveBeenCalledTimes(1);
    const [params, options] = fake.paymentIntents.create.mock.calls[0] as [
      Stripe.PaymentIntentCreateParams,
      Stripe.RequestOptions,
    ];
    expect(params.amount).toBe(10_000);
    expect(params.currency).toBe('eur');
    expect(params.application_fee_amount).toBe(200);
    // No payment method supplied → the browser confirms and may pick any enabled method.
    expect(params.automatic_payment_methods).toEqual({ enabled: true });
    expect(params.metadata).toEqual({ payrata_environment: 'sandbox' });
    // Direct Charge: the intent lives on the merchant's connected account.
    expect(options.stripeAccount).toBe(STRIPE_ACCOUNT_ID);

    expect(result).toEqual({
      paymentIntentId: 'pi_test_1',
      clientSecret: 'pi_test_1_secret',
      stripeStatus: 'requires_payment_method',
      amountMinor: 10_000,
      currency: 'eur',
      applicationFeeMinor: 200,
    });
  });

  it('confirms server-side when a payment method is supplied', async () => {
    const fake = fakeStripe({ status: 'succeeded' });

    await createDirectCharge(
      { stripe: fake.stripe },
      chargeInput({ paymentMethod: 'pm_test_1', metadata: { order_id: 'order_1' } }),
    );

    const [params] = fake.paymentIntents.create.mock.calls[0] as [Stripe.PaymentIntentCreateParams];
    expect(params.payment_method).toBe('pm_test_1');
    expect(params.confirm).toBe(true);
    expect(params.automatic_payment_methods).toBeUndefined();
    expect(params.metadata).toEqual({ order_id: 'order_1', payrata_environment: 'sandbox' });
  });

  it('forwards the idempotency key as the request option', async () => {
    const fake = fakeStripe();

    await createDirectCharge(
      { stripe: fake.stripe },
      chargeInput({ idempotencyKey: '01J8Z2X0MERCHANTORDER' }),
    );

    const [, options] = fake.paymentIntents.create.mock.calls[0] as [
      Stripe.PaymentIntentCreateParams,
      Stripe.RequestOptions,
    ];
    expect(options.idempotencyKey).toBe('01J8Z2X0MERCHANTORDER');
    expect(options.stripeAccount).toBe(STRIPE_ACCOUNT_ID);
  });

  it('omits the idempotency key when the caller does not supply one', async () => {
    const fake = fakeStripe();

    await createDirectCharge({ stripe: fake.stripe }, chargeInput());

    const [, options] = fake.paymentIntents.create.mock.calls[0] as [
      Stripe.PaymentIntentCreateParams,
      Stripe.RequestOptions,
    ];
    expect(options.idempotencyKey).toBeUndefined();
  });

  it('rejects a negative application fee before calling Stripe', async () => {
    const fake = fakeStripe();

    await expect(
      createDirectCharge({ stripe: fake.stripe }, chargeInput({ applicationFeeMinor: -1 })),
    ).rejects.toBeInstanceOf(FinancialInvariantError);
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('rejects an application fee larger than the charge', async () => {
    const fake = fakeStripe();

    await expect(
      createDirectCharge({ stripe: fake.stripe }, chargeInput({ applicationFeeMinor: 20_000 })),
    ).rejects.toBeInstanceOf(FinancialInvariantError);
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('rejects a non-positive amount', async () => {
    const fake = fakeStripe();

    await expect(
      createDirectCharge({ stripe: fake.stripe }, chargeInput({ amountMinor: 0 })),
    ).rejects.toBeInstanceOf(FinancialInvariantError);
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });
});

describe('directChargeTransactionStatus', () => {
  it('maps only money-moving states', () => {
    expect(directChargeTransactionStatus('succeeded')).toBe('captured');
    expect(directChargeTransactionStatus('requires_capture')).toBe('authorized');
    expect(directChargeTransactionStatus('canceled')).toBe('cancelled');
  });

  it('keeps every other live state in provider_processing', () => {
    for (const status of [
      'requires_payment_method',
      'requires_confirmation',
      'requires_action',
      'processing',
    ] as Stripe.PaymentIntent.Status[]) {
      expect(directChargeTransactionStatus(status)).toBe('provider_processing');
    }
  });
});
