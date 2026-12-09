# Payrata — Two-Track Architecture

## Track 1: Direct Orchestrator (Stripe Connect)
[Mermaid diagram]
Merchant onboarded → Stripe Connect account linked → customer checkout
→ Direct Charge on connected account → BNPL method (Klarna/Scalapay/Alma/Billie)
→ funds settle to merchant IBAN → Payrata collects application fee

Key decisions:
- Merchant is Merchant of Record
- Funds never touch Payrata's balance sheet
- BNPL enabled per connected account via Stripe PaymentMethodConfiguration
- `merchant_payout_minor` is NULL (Stripe handles payout)
- `payrata_fee_minor` tracked for revenue reporting

## Track 2: Merchant of Record (Payrata EU entity)
[Mermaid diagram]
Customer checkout → VIES check (if VAT ID provided) → VAT computed
→ charge on Payrata platform account → payout = net − fee − reserve
→ reserve held in merchant_reserves → release at 60-90 days
→ monthly CSV export

Key decisions:
- Payrata EU entity is Merchant of Record (disclosed reseller)
- VIES check at checkout; valid B2B = 0% reverse charge; B2C = destination country VAT
- Payout calculated strictly on net (excluding VAT)
- Rolling reserve 10-15% held 60-90 days, per-merchant configurable
- `merchant_payout_minor = net − fee − reserve` enforced by DB trigger

## Decision table
| | Track 1 | Track 2 |
|---|---|---|
| Merchant of Record | Merchant | Payrata EU |
| Funds settle to | Merchant IBAN | Payrata → merchant payout |
| VAT computed | By merchant/Stripe | By Payrata at checkout |
| Reserve | None (merchant's risk) | 10-15%, 60-90 days |
| Payout field | NULL | net − fee − reserve |
| Stripe model | Connect Direct Charges | Platform charge + transfer |

## Notes for Marco
- Reserve window implemented as specified (60-90 days). Industry standard for high-risk is 90-180 days — schema supports per-merchant configuration if you want to adjust later.
- Track 1 end-to-end requires the Stripe Connect platform account to be set up. Confirm ready, or authorize test-mode connected accounts for the staging demo.
- Track 2 VIES check uses the free EU VIES API — no credentials needed beyond your company's VAT number for the consultation record.