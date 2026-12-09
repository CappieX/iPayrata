# Payrata — Two-Track Architecture

**Status:** Approved architecture, schema implemented and verified against live database
**Last updated:** 2026-12-10
**Owner:** Fitsum Mulugeta Tesfaye

---

## Overview

Payrata supports two native merchant models from day one. The track is set **at merchant creation**, not per checkout — a merchant is one track or the other for their lifetime. This is enforced by `merchants.track` (enum: `direct_orchestrator`, `merchant_of_record`) and a DB trigger that only allows platform admins to change it.

| Dimension                   | Track 1 — Direct Orchestrator                                                                                                                                                                                                    | Track 2 — Merchant of Record                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Model**                   | Stripe Connect Direct Charges                                                                                                                                                                                                    | Payrata EU entity as MoR                                                                                      |
| **Who is MoR**              | The merchant                                                                                                                                                                                                                     | Payrata EU entity (disclosed reseller)                                                                        |
| **Funds settle to**         | Merchant IBAN directly                                                                                                                                                                                                           | Payrata → merchant payout                                                                                     |
| **Payrata revenue**         | `application_fee_amount` on each charge                                                                                                                                                                                          | Spread on net payout + software fee                                                                           |
| **VAT**                     | Merchant's responsibility                                                                                                                                                                                                        | Payrata computes at checkout                                                                                  |
| **VIES check**              | Not required                                                                                                                                                                                                                     | Required at checkout (if VAT ID provided)                                                                     |
| **Rolling reserve**         | None (merchant's risk)                                                                                                                                                                                                           | 10–15%, held 60–90 days, configurable per merchant                                                            |
| **`merchant_payout_minor`** | `NULL` (Stripe settles)                                                                                                                                                                                                          | `net − fee − reserve` (enforced by DB trigger)                                                                |
| **Target merchants**        | Italian clinics (medical, dental, aesthetic) and local service businesses that pass direct KYC under iSellForYou's Stripe Connect platform. Funds settle directly to the merchant IBAN; Payrata's balance sheet is not involved. | Foreign entities (Dubai, US, UK) and high-ticket merchants where Payrata EU entity acts as Merchant of Record |

---

## 1. Inprimepay Reference-Platform Analysis

### 1.1 Access note and evidence basis

The shared login stopped working partway through the review. This analysis is therefore based on Inprimepay's public API documentation, Terms of Service, WordPress plugin disclosures, and Stripe Connect's documented BNPL patterns. A module-by-module walkthrough inside the dashboard remains open pending working credentials.

### 1.2 What Inprimepay is

Inprimepay is an Italian POS/payment aggregator combining BNPL, cards, wallets, QR codes, Pay by Link, Tap to Pay, and recurring payments in one merchant dashboard. It positions itself as a unified layer over multiple providers, rather than as a payment processor itself.

### 1.3 Hosted checkout flow

The API documentation indicates a Hosted Checkout model. The merchant redirects the customer to Inprimepay's hosted checkout page:

https://app.inprimepay.com/#/cpl/{MERCHANT_ID}?amount=...&type=installments&callback_url=

The customer selects a payment method (BNPL provider, card, or wallet) inside Inprimepay's hosted page rather than on the merchant's website. After completion, Inprimepay sends a webhook to the merchant's `callback_url` with HMAC-SHA256 signature validation. The merchant's system receives the result; the payment flow remains within the hosted payment environment.

### 1.4 Stripe Connect architecture (confirmed in ToS)

Inprimepay's Terms of Service state that its integrated payment systems, card solutions, Tap to Pay, deferred payments, and recurring payments are provided via Stripe Connect infrastructure. The Terms also state that Inprimepay does not manage funds or carry out financial activities, and that financial flows, authorizations, collections, refunds, and transfers are handled exclusively by Stripe or other authorized providers.

This is consistent with the Stripe Connect **Direct Charges** pattern: funds settle to the connected merchant account, while the platform may collect an application fee. Stripe documentation describes the application fee as transferring to the platform account balance when the connected account collects the payment.

### 1.5 BNPL integration pattern

Inprimepay's WooCommerce plugin describes direct integration with Klarna, Alma, Scalapay, and Billie for installment payments. Its public site describes offering Klarna, Scalapay, and Alma through one architecture.

The technical interpretation is that Inprimepay routes BNPL through Stripe Connect rather than maintaining separate direct provider integrations. Stripe Connect child PaymentMethodConfigurations apply to payments created on connected accounts using Direct Charges and allow a platform to control which BNPL methods connected accounts can offer. Stripe support covers Klarna, Alma, and Billie through Connect, and Scalapay through the PaymentMethodConfiguration API.

The Terms' statement that Klarna, Alma, Stripe, and other payment systems do not require activation fees is consistent with provider relationships being managed through Stripe rather than separately by Inprimepay.

### 1.6 Dashboard model

Inprimepay's merchant dashboard is described as a centralized operations panel for transactions, transfers, statistics, payment links, and QR codes. It acts as the merchant interface to the Stripe connected account, presenting Stripe-reported information alongside Inprimepay's payment-link and QR-generation layer.

### 1.7 What Inprimepay does not do

- It does not act as Merchant of Record; its Terms explicitly disclaim fund management.
- It does not compute or remit VAT; that remains the merchant's responsibility.
- It does not hold rolling reserves as a platform-level MoR reserve model; Stripe handles reserves on the connected account.
- Its model depends on merchants passing Stripe KYC and having supported EU/UK Stripe accounts.

### 1.8 Assessment and Payrata opportunity

Inprimepay's model is clean and relatively low-risk for Track 1. It validates a Direct Charges architecture with BNPL routed through Stripe Connect child PaymentMethodConfigurations, platform revenue through `application_fee_amount`, and funds settling directly to the merchant.

The identified market gap is structural rather than an execution flaw: a merchant that cannot pass Stripe KYC under the applicable entity or does not have a supported account may not fit that model. Track 2 is intended to serve foreign entities (Dubai, US, UK) and high-ticket merchants by making Payrata's EU entity the disclosed seller and Merchant of Record.

A proposed Payrata improvement is to retain hosted-checkout safety while offering a more merchant-branded experience, displaying the merchant's logo and name on the checkout page rather than presenting only Payrata branding. The intended architecture remains PCI-minimal; this is a product direction, not a claim that PCI obligations disappear.

### 1.9 Module inventory (from public documentation)

| Module                        | Interface                                                                 | Evidence          |
| ----------------------------- | ------------------------------------------------------------------------- | ----------------- |
| Hosted Checkout               | `app.inprimepay.com/#/cpl/{MERCHANT_ID}?amount=...&type=...`              | API docs          |
| Custom Payment Link API       | `POST /api/custom-payment-links/openapi/generate` (X-Api-Key auth)        | API docs          |
| Webhook Receiver              | `POST {callback_url}` with `payment_succeeded`, HMAC-SHA256               | API docs          |
| Stripe Connect (funds)        | Direct Charges on connected accounts; Inprimepay collects application fee | ToS + Stripe docs |
| BNPL routing                  | Stripe child PaymentMethodConfigurations for Klarna/Scalapay/Alma/Billie  | Stripe docs       |
| Merchant Dashboard            | Transactions, transfers, stats, links, QR codes                           | Public site       |
| WooCommerce Plugin            | WordPress checkout + shortcode mode                                       | Plugin page       |
| QR / Pay-by-Link / Tap-to-Pay | Alternate entry to Hosted Checkout                                        | Partner page      |

**What cannot be verified without dashboard access:** internal dashboard module structure, per-merchant provider configuration UI, onboarding verification gates, internal error handling flows.

### 1.10 Open questions requiring working credentials

1. Does Inprimepay collect a platform application fee on Direct Charges, or is revenue purely subscription-based? Its pricing page shows a €399/month plan; confirmation would further validate the Track 1 revenue model.
2. How does its dashboard handle multi-provider BNPL configuration: per merchant or platform-wide? This may inform the behavior of Payrata's `merchant_provider_configs` table.
3. Can checkout pre-select a BNPL provider through a query-string parameter (for example, `&provider=klarna`), or does the customer always choose from the full list?

---

## 2. Track 1 — Direct Orchestrator (Stripe Connect)

In Track 1, the merchant remains the Merchant of Record. The merchant completes direct KYC under iSellForYou's Stripe Connect platform. Stripe Connect processes the Direct Charge on the connected account, settles funds directly to the merchant's IBAN, and transfers Payrata's application fee to the platform.

```mermaid
sequenceDiagram
    participant M as Merchant
    participant P as Payrata
    participant S as Stripe Connect
    participant BNPL as BNPL Provider
    participant C as Customer
    participant B as Merchant IBAN

    M->>P: Merchant onboarding: direct KYC passed
    P->>S: Create connected account
    S-->>P: Return account_id and capabilities
    P->>P: Persist merchant_stripe_accounts row
    C->>P: Customer opens payment link / QR
    P->>S: Create PaymentIntent on connected account<br/>(Direct Charge + application_fee_amount)
    S->>BNPL: Route to selected BNPL method
    BNPL-->>S: Authorization result
    S-->>P: Payment confirmation
    S->>B: Settle funds directly to merchant IBAN
    P->>P: Record transaction: merchant_payout_minor = NULL
    S-->>P: Transfer application fee to Payrata
```
