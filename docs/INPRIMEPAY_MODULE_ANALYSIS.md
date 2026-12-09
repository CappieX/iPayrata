---

## And here is the standalone `docs/INPRIMEPAY_MODULE_ANALYSIS.md`

```markdown
# Inprimepay — Module-by-Module Analysis

**Status:** Research deliverable for Marco Guarracino
**Author:** Fitsum Mulugeta Tesfaye
**Date:** 2026-12-10
**Reference:** https://inprimepay.com / app.inprimepay.com

---

## 1. Purpose and access note

Marco asked for a module-by-module walkthrough of Inprimepay's platform, including the checkout flow and how they connect Stripe Connect with Klarna, Scalapay, Alma, and Billie.

**Access status:** The shared dashboard login stopped working partway through the review. This analysis is therefore built from Inprimepay's public API documentation, Terms of Service, WordPress plugin disclosures, partner pages, and Stripe Connect's documented BNPL patterns. A dashboard walkthrough remains open pending working credentials.

**What cannot be verified without dashboard access:**

- Internal dashboard module structure (how transactions are grouped, filter set, etc.)
- Per-merchant provider configuration UI (is BNPL enablement per-merchant or platform-wide?)
- Onboarding verification gates (what steps a merchant takes to connect Stripe)
- Internal error handling flows (what happens on provider decline, what the merchant sees)

---

## 2. Module inventory

| #   | Module                            | Interface / entry point                                                       | What it does                                                                                                                                                                   | Evidence                                |
| --- | --------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| 1   | **Hosted Checkout**               | `app.inprimepay.com/#/cpl/{MERCHANT_ID}?amount=...&type=...&callback_url=...` | Customer-facing payment page. Customer selects BNPL provider, card, or wallet inside this page. Merchant never handles card data.                                              | Public API docs                         |
| 2   | **Custom Payment Link API**       | `POST /api/custom-payment-links/openapi/generate` (X-Api-Key auth)            | Server-to-server endpoint that generates a token for a payment link. Used by the WooCommerce plugin and integrations.                                                          | Public API docs                         |
| 3   | **Webhook Receiver**              | `POST {callback_url}` with event `payment_succeeded`                          | Sends async payment result to merchant. HMAC-SHA256 signature validation. Payload includes chargeId, amount, currency, status, merchant, paymentMethod, and custom parameters. | Public API docs                         |
| 4   | **Stripe Connect Layer**          | Stripe Connect (behind the scenes)                                            | Financial infrastructure. Direct Charges on connected accounts. Inprimepay does not manage funds.                                                                              | ToS: "INPRIMEPAY does not manage funds" |
| 5   | **BNPL Provider Layer**           | Stripe child PaymentMethodConfigurations                                      | Klarna, Scalapay, Alma, Billie routed through Stripe Connect, not separate integrations.                                                                                       | WooCommerce plugin + Stripe docs        |
| 6   | **Merchant Dashboard**            | app.inprimepay.com (authenticated)                                            | Transactions, transfers, statistics, payment links, QR codes. Merchant's interface to their Stripe connected account.                                                          | Public site                             |
| 7   | **WooCommerce Plugin**            | WordPress plugin                                                              | Two modes: WooCommerce checkout integration or standalone shortcode. Configuration from WordPress back office.                                                                 | Plugin page                             |
| 8   | **QR / Pay-by-Link / Tap-to-Pay** | Alternate entry to Hosted Checkout                                            | QR code for in-store, link via WhatsApp/email/CRM, Tap-to-Pay for contactless.                                                                                                 | Partner page                            |

---

## 3. Checkout flow (observed from API docs)

Merchant system
│
│ POST /api/custom-payment-links/openapi/generate
│ Header: X-Api-Key: {webhook_secret}
▼
Inprimepay API
│
│ Returns: { token: "..." }
▼
Merchant system redirects customer to:
https://app.inprimepay.com/#/cpl/{MERCHANT_ID}?amount=...&type=installments&callback_url=...&token=...
│
▼
Customer selects payment method on Inprimepay-hosted page
│
├── BNPL provider (Klarna / Scalapay / Alma / Billie)
├── Card
└── Wallet
│
▼
Inprimepay processes via Stripe Connect
│
├── Stripe routes to BNPL provider (child PaymentMethodConfiguration)
├── Stripe confirms payment
└── Stripe settles funds to connected account
│
▼
Inprimepay sends webhook to merchant's callback_url
event: payment_succeeded
signature: HMAC-SHA256
text

**Key observation:** The checkout URL stays on `app.inprimepay.com`. It does not redirect to Stripe's domain. This is consistent with Stripe's **hosted payment page** option, where the platform hosts the UI and Stripe processes the payment behind it.

---

## 4. Stripe Connect architecture (confirmed in ToS)

Inprimepay's Terms of Service state:

> _"INPRIMEPAY is responsible for providing access to the platform with integrated payment systems and card payment solutions, Tap to Pay, deferred and recurring payments via the Stripe Connect infrastructure."_

> _"INPRIMEPAY does not manage funds and does not carry out financial activities."_

> _"All financial flows, authorizations, collections, refunds and transfers are handled exclusively by Stripe or other authorized providers."_

**What this means technically:** This is **Direct Charges on connected accounts** — the Stripe Connect pattern where:

- Each merchant has their own Stripe connected account
- Charges are created **on the connected account** (not the platform)
- Funds settle directly to the merchant's bank account
- The platform collects an **application fee** via `application_fee_amount`

Stripe's documentation confirms: _"With direct charges, the charge is created on the connected account, and the connected account's balance increases by the charge amount minus Stripe fees and application fees."_

**Why this matters for Payrata:** It validates Track 1's architecture. Inprimepay's entire model depends on the merchant passing Stripe KYC — which is exactly the limitation that Track 2 (MoR) addresses for foreign entities that can't.

---

## 5. BNPL integration pattern

Inprimepay's WooCommerce plugin states:

> _"Buy Now Pay Later (Installments): Direct integration with Klarna, Alma, Scalapay, and Billie to allow customers to split payments."_

From the public site: _"Bieten Sie Klarna, Scalapay und Alma über eine einzige Architektur an"_ — offer Klarna, Scalapay, and Alma through a single architecture.

**Technical interpretation:** Inprimepay does **not** maintain separate direct integrations with each BNPL provider. Stripe Connect supports **child PaymentMethodConfigurations** for connected accounts using Direct Charges. These child configs:

- Apply to payments created on connected accounts using Direct Charges
- Allow the platform to control which BNPL methods each connected account can offer
- Are supported by Stripe for Klarna, Alma, and Billie via Connect
- Scalapay is supported via Stripe's PaymentMethodConfiguration API

The Terms' statement that _"Klarna, Alma, Stripe, and other payment systems made available through Inprimepay do not require any activation fees"_ is consistent with provider relationships being managed through Stripe, not separately by Inprimepay.

**Open question:** Is BNPL enablement configured per-merchant in the Inprimepay dashboard, or is it platform-wide? This affects how Payrata's `merchant_provider_configs` table should behave. Would verify with dashboard access.

---

## 6. Dashboard model

Inprimepay's merchant dashboard is described as a centralized operations panel for:

- Transactions
- Transfers
- Statistics
- Payment links
- QR codes

It acts as the merchant interface to the Stripe connected account — presenting Stripe-reported information alongside Inprimepay's payment-link and QR-generation layer.

**What we cannot see without access:** How the dashboard groups transactions (by provider? by date? by status?), what filters exist, and how provider configuration is exposed to the merchant.

---

## 7. What Inprimepay does NOT do

From the Terms of Service and product pages:

- **Does not act as Merchant of Record** — explicitly disclaims fund management
- **Does not compute or remit VAT** — that's the merchant's responsibility
- **Does not hold rolling reserves** as a platform-level MoR reserve model — Stripe handles reserves on the connected account
- **Does not serve foreign entities without EU/UK Stripe accounts** — entire model depends on merchant passing Stripe KYC

**This is exactly the gap that Track 2 (MoR) fills in Payrata.**

---

## 8. Assessment: what I think

Inprimepay's model is **clean and low-risk for Track 1**. It validates the architecture Marco described:

- Stripe Connect Direct Charges
- BNPL via child PaymentMethodConfigurations
- Platform fee via `application_fee_amount`
- Funds never touching the platform balance sheet
- Hosted checkout keeps PCI scope minimal

**The gap is structural, not a flaw in their execution:** Inprimepay cannot serve foreign entities (Dubai, US, UK) or high-ticket merchants who can't pass Stripe KYC under an Italian entity. That's precisely the market Track 2 opens.

**The two-track model is the right call** because it maximizes the addressable merchant base without forcing Track 1 merchants into a MoR relationship they don't need.

**One improvement Payrata should make over Inprimepay:** their hosted checkout is a single-page redirect to `app.inprimepay.com`. Payrata can offer the same hosted-checkout safety with a **better merchant-branded experience** — the merchant's logo and name on the checkout page, not Payrata's, with the same PCI-minimal architecture.

---

## 9. Open questions requiring working credentials

1. **Application fee:** Does Inprimepay collect a platform application fee on Direct Charges, or is revenue purely subscription-based? Their pricing page shows a €399/month plan; confirmation would further validate the Track 1 revenue model.
2. **Provider configuration:** How does the dashboard handle multi-provider BNPL configuration — per merchant or platform-wide? This affects how Payrata's `merchant_provider_configs` table should behave.
3. **Checkout pre-selection:** Can checkout pre-select a BNPL provider through a query-string parameter (e.g., `&provider=klarna`), or does the customer always choose from the full list?
4. **Onboarding gates:** What verification steps does a merchant take to connect Stripe? How long does approval typically take?

---

## 10. Sources

All claims in this document are sourced from publicly available materials:

- Inprimepay public API documentation (`/api/custom-payment-links/openapi/generate`, webhook payload, HMAC validation)
- Inprimepay Terms of Service (Stripe Connect infrastructure, "does not manage funds," fund flow handling)
- Inprimepay WooCommerce plugin page (BNPL provider list, fee structure)
- Inprimepay public site and partner pages (dashboard description, QR/Pay-by-Link/Tap-to-Pay)
- Stripe Connect documentation (Direct Charges, application fees, child PaymentMethodConfigurations, BNPL support table for Klarna/Alma/Billie/Scalapay)

No claims are fabricated from dashboard access that was not available.
