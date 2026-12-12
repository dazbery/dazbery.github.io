# Secure Razorpay checkout rollout

This change keeps the GitHub Pages storefront static and moves payment creation, payment verification, and verified order/review writes into a Supabase Edge Function.

## Before enabling the new checkout

1. Back up the Supabase project and review `supabase/migrations/20261212000000_secure_checkout.sql`. It removes browser INSERT policies on `orders` and `reviews`, replaces order reads with an owner-only policy, and adds payment ID uniqueness. Run it in the Supabase SQL Editor only after confirming that the `orders.user_id` column exists and the existing admin workflow uses the Supabase dashboard/service role or has a separate server-side path.
2. Deploy `supabase/functions/checkout/index.ts` as the `checkout` Edge Function with JWT verification disabled, because guest checkout is supported. Example: `supabase functions deploy checkout --no-verify-jwt`.
3. Set these Edge Function secrets in the Supabase project (never in this repository):
   - `RAZORPAY_KEY_ID` — Razorpay live key ID.
   - `RAZORPAY_KEY_SECRET` — Razorpay secret.
   - `SUPABASE_SERVICE_ROLE_KEY` — Supabase service role key.
   - `SUPABASE_ANON_KEY` — Supabase publishable/anon key.
   Supabase supplies `SUPABASE_URL` to deployed functions.
4. Confirm Razorpay is configured to capture payments. The function also attempts to capture an authorized payment before confirming the order.
5. Configure the function's allowed origins in `index.ts` if the production site uses a different hostname.

## Rollout

Deploy the Edge Function and apply the SQL migration before merging this website change. Otherwise checkout and review submissions will fail. Test a successful payment, a dismissed checkout, invalid signatures, duplicate verification, an authenticated order, and a guest order in the Razorpay test environment before using live credentials.
