# Secure Razorpay checkout rollout

This change keeps the GitHub Pages storefront static and moves payment creation, payment verification, order writes, and verified review submissions into a Supabase Edge Function. A Razorpay webhook can finish an order if the customer's browser closes during payment confirmation.

## Before enabling the new checkout

1. Back up the Supabase project. Review `supabase/migrations/20261212000000_secure_checkout.sql` before running it. It creates a private checkout-session table, removes browser INSERT policies on `orders` and `reviews`, replaces order reads with an owner-only policy, and adds uniqueness constraints. Run it only after confirming the `orders.user_id`, `orders.payment_id`, `orders.order_code`, and review columns match this storefront. It removes existing order SELECT policies, so confirm any separate admin interface uses the Supabase dashboard/service role or has its own server-side access.
2. Deploy `supabase/functions/checkout/index.ts` as the `checkout` Edge Function with JWT verification disabled to allow guest checkout. Example: `supabase functions deploy checkout --no-verify-jwt`.
3. Set these Edge Function secrets in Supabase (never in this repository):
   - `RAZORPAY_KEY_ID` — Razorpay live key ID.
   - `RAZORPAY_KEY_SECRET` — Razorpay secret.
   - `RAZORPAY_WEBHOOK_SECRET` — secret chosen when creating the Razorpay webhook.
   - `SUPABASE_SERVICE_ROLE_KEY` — Supabase service role key.
   - `SUPABASE_ANON_KEY` — Supabase publishable/anon key.
   Supabase supplies `SUPABASE_URL` to deployed functions.
4. In Razorpay, create a webhook for `payment.captured` and `payment.authorized` pointing to `https://cccpqyfbwofkfydcacxo.supabase.co/functions/v1/checkout/webhook`. Set its signing secret to the same value as `RAZORPAY_WEBHOOK_SECRET`.
5. Configure the function's allowed origins in `index.ts` if the production site uses a different hostname.

## Rollout

Before merging, set the Edge Function secrets and test it with Razorpay test credentials. Then enable Supabase's production deployment option and merge the PR so the migration and function deploy together; otherwise checkout and review submission will fail. Verify successful guest and logged-in payments, a dismissed checkout, invalid signatures, duplicate verification, webhook recovery, and access to another user's order before switching to live credentials.

The webhook and client confirmation both create the same order through a unique payment ID, so either path can recover after the other. Keep an eye on Edge Function logs and Razorpay webhook delivery status during rollout.
