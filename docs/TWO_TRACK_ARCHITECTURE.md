# Payrata — Two-Track Architecture

**Status:** Approved architecture, schema implemented and verified
**Last updated:** 2026-12-10
**Owner:** Fitsum Mulugeta Tesfaye

---

## Overview

Payrata supports two native merchant models from day one. The track is set **at merchant creation**, not per checkout — a merchant is one track or the other for their lifetime. This is enforced by `merchants.track` (enum: `direct_orchestrator`, `merchant_of_record`) and a DB trigger that only allows platform admins to change it.

| | Track 1 — Direct Orchestrator | Track 2 — Merchant of Record |
|---|---|---|
| **Model** | Stripe Connect Direct Charges | Payrata EU entity as MoR |
| **Who is MoR** | The merchant | Payrata EU entity (disclosed reseller) |
| **Funds settle to** | Merchant IBAN directly | Payrata → merchant payout |
| **Payrata revenue** | `application_fee_amount` on each charge | Spread on net payout + software fee |
| **VAT** | Merchant's responsibility | Payrata computes at checkout |
| **VIES check** | Not required | Required at checkout (if VAT ID provided) |
| **Rolling reserve** | None (merchant's risk) | 10–15%, held 60–90 days |
| **`merchant_payout_minor`** | `NULL` (Stripe settles) | `net − fee − reserve` (enforced by trigger) |
| **Target merchants** | Italian clinics, local businesses that pass direct KYC | Foreign entities (Dubai, US, UK), high-ticket merchants |

---

## Track 1 — Direct Orchestrator (Stripe Connect)

```mermaid
sequenceDiagram
    participant M as Merchant
    participant P as Payrata
    participant S as Stripe Connect
    participant BNPL as Klarna / Scalapay / Alma / Billie
    participant C as Customer
    participant B as Merchant IBAN

    M->>P: Onboard (KYC passed)
    P->>S: Create connected account
    S-->>P: account_id, capabilities
    P->>P: merchant_stripe_accounts row
    C->>P: Checkout (payment link / QR)
    P->>S: Create PaymentIntent on connected account<br/>(Direct Charge + application_fee_amount)
    S->>BNPL: Route to selected BNPL method
    BNPL-->>S: Authorization
    S-->>P: Payment confirmed
    S->>B: Settle funds (merchant is MoR)
    P->>P: transactions row, merchant_payout_minor = NULL
    S-->>P: application_fee transferred to Payrata