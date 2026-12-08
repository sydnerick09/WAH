# Investment module: Daraja and USD/KES setup

This is an additive upgrade to the existing WAH Next.js application. Existing non-investment Daraja payment purposes continue through the existing `lib/mpesaStore.js` flow; the investment-specific settlement branch is selected only when the stored transaction purpose is `investment`.

## 1. Apply database migrations

In the existing Supabase project, run these scripts in order if they have not already been applied:

1. `db/investment-system.sql`
2. `db/mpesa-tables.sql` (the existing shared Daraja transaction ledger)
3. `db/investment-daraja-upgrade.sql` (new investment currency/payment fields and idempotent callback RPC)

Do not drop or recreate existing tables. The new migration uses `ADD COLUMN IF NOT EXISTS`, creates supporting indexes, and installs `confirm_daraja_investment_payment`.

## 2. Configure Vercel environment variables

Set these in Vercel → Project → Settings → Environment Variables:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY` (server only; never prefix this with `NEXT_PUBLIC_`)
- `ADMIN_SECRET`
- `SESSION_SECRET`
- `DARAJA_ENV` (`sandbox` for testing, `production` for live)
- `DARAJA_CONSUMER_KEY`
- `DARAJA_CONSUMER_SECRET`
- `DARAJA_PASSKEY`
- `DARAJA_SHORTCODE`
- `DARAJA_STK_TRANSACTION_TYPE` (`CustomerPayBillOnline` or `CustomerBuyGoodsOnline`, according to the Daraja shortcode)
- `DARAJA_TILL` when using Buy Goods
- `DARAJA_CALLBACK_BASE_URL` (the public HTTPS origin of this deployed application)
- `DARAJA_CALLBACK_SECRET` (a long random secret; required before investment STK requests are accepted)

The existing `lib/daraja.js` constructs the callback URL as:
`{DARAJA_CALLBACK_BASE_URL}/api/mpesa/stk-callback?k={DARAJA_CALLBACK_SECRET}`

Register/allow that callback URL in the Safaricom Daraja application as required by the Daraja portal. The callback URL must be publicly reachable over HTTPS.

### USD/KES rate

- Leave `USD_KES_RATE` blank to use the live feed at `USD_KES_RATE_URL` (default: `https://open.er-api.com/v6/latest/USD`).
- Set `USD_KES_RATE` to a positive numeric value to pin a reviewed/configurable rate. This override takes precedence over the live feed.
- Live rates are cached in each warm serverless instance for 15 minutes.
- The payable M-PESA amount is rounded up to the next whole KES to avoid under-collection caused by Daraja's integer amount requirement. The selected rate and KES amount are stored on the investment and payment record.

## 3. Payment lifecycle

1. The authenticated client chooses a USD principal within the active plan limits.
2. The server resolves the registered phone number, calculates the KES amount, stores a pending investment, and starts the existing Daraja STK Push client.
3. The checkout and merchant request IDs, KES amount, phone, customer identity, and pending status are stored.
4. The existing `/api/mpesa/stk-callback` verifies the callback secret and passes the callback to the shared transaction store.
5. For purpose `investment`, the store invokes `confirm_daraja_investment_payment`. That database function locks the payment and investment, rejects mismatches/non-pending investments, and activates the investment once only after a Safaricom receipt is present.
6. A failed/cancelled callback marks the pending payment failed and the investment cancelled. A still-processing response remains pending. Duplicate callbacks are idempotent.

Do not manually mark an investment paid while its Daraja checkout is pending. Admin manual credits are separate and must be based on independently verified external payment.

## 4. Operational checks before production

- Test with Daraja sandbox credentials and a test phone first.
- Verify the callback reaches `/api/mpesa/stk-callback` and the M-PESA receipt appears in `investment_payments`.
- Confirm a successful callback changes `investments.payment_status` to `paid`, `status` to `active`, and sets investment/maturity dates.
- Confirm failed/cancelled STK requests do not activate an investment.
- Confirm duplicate callback delivery does not create a second activation.
- Test a withdrawal request before maturity (must be rejected), after maturity (must be accepted once), and duplicate requests (must be rejected).
- Confirm the existing non-investment Daraja flows still work after deployment.

## 5. Important security notes

- Keep Daraja credentials, the Supabase service-role key, `ADMIN_SECRET`, and `SESSION_SECRET` in server-side Vercel environment variables only.
- `ADMIN_SECRET` is the existing admin API authorization mechanism in this codebase. Use a long random value, restrict access to the admin page, and plan migration to server-issued admin sessions before treating the admin interface as a high-assurance financial control.
- Admin payment confirmation must represent a real independently verified payment. Never use it to simulate a payment.
- The current withdrawal management flow records administrator-approved/rejected/completed payouts. It does not automatically initiate a B2C transfer; the administrator must record the real payout confirmation reference when marking a payout successful.
