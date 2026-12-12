import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const allowedOrigins = new Set([
  "https://dazbery.com",
  "https://www.dazbery.com",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

const corsHeaders = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
});

const json = (body: unknown, status: number, origin: string) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });

const fail = (message: string, status = 400): never => {
  throw Object.assign(new Error(message), { status });
};

const requiredEnv = (key: string) => {
  const value = Deno.env.get(key);
  if (!value) throw new Error(`Missing server configuration: ${key}`);
  return value;
};

const trimText = (value: unknown, max: number, label: string) => {
  if (typeof value !== "string") fail(`Invalid ${label}`);
  const result = value.trim();
  if (!result || result.length > max) fail(`Invalid ${label}`);
  return result;
};

const getQuantity = (value: unknown) => {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 20) {
    fail("Quantity must be between 1 and 20");
  }
  return value as number;
};

const normalizeCoupon = (value: unknown) => {
  if (value == null || value === "") return "";
  if (typeof value !== "string") fail("Invalid coupon");
  const coupon = value.trim().toUpperCase();
  if (coupon !== "DAZBERY50") fail("Invalid coupon code");
  return coupon;
};

const amountFor = (quantity: number, coupon: string) =>
  quantity * (coupon ? 299 : 599) * 100;

const getUserId = async (request: Request, supabaseUrl: string, anonKey: string) => {
  const authorization = request.headers.get("Authorization");
  if (!authorization) return null;
  if (!authorization.startsWith("Bearer ")) fail("Invalid login session", 401);
  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: authorization },
  });
  if (!response.ok) fail("Invalid login session", 401);
  const user = await response.json();
  return typeof user.id === "string" ? user.id : fail("Invalid login session", 401);
};

const razorpayRequest = async (path: string, method: string, body?: unknown) => {
  const keyId = requiredEnv("RAZORPAY_KEY_ID");
  const keySecret = requiredEnv("RAZORPAY_KEY_SECRET");
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Razorpay API request failed", response.status);
    fail("Payment service could not complete the request", 502);
  }
  return data;
};

const safeEqual = (left: string, right: string) => {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
};

const verifySignature = async (orderId: string, paymentId: string, signature: string) => {
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const secret = requiredEnv("RAZORPAY_KEY_SECRET");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${orderId}|${paymentId}`)),
  );
  const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return safeEqual(expected, signature.toLowerCase());
};

const serviceRequest = async (path: string, method: string, body?: unknown) => {
  const url = requiredEnv("SUPABASE_URL");
  const serviceKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
  const response = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      ...(body ? { "Content-Type": "application/json", Prefer: "return=representation" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    console.error("Supabase database request failed", response.status, result);
    fail("Could not save the order. Contact support with your payment ID.", 502);
  }
  return result;
};

const validateShipping = (body: Record<string, unknown>) => {
  const customer_name = trimText(body.customer_name, 100, "name");
  const phone = trimText(body.phone, 24, "phone");
  if (!/^[+()\d\s.-]{8,24}$/.test(phone)) fail("Invalid phone number");
  const address = trimText(body.address, 300, "address");
  const pin = trimText(body.pin, 6, "PIN code");
  if (!/^\d{6}$/.test(pin)) fail("PIN code must contain 6 digits");
  const city = trimText(body.city, 100, "city");
  const state = trimText(body.state, 100, "state");
  return { customer_name, phone, address: `${address}, ${city} - ${pin}, ${state}` };
};

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("Origin") || "";
  if (!allowedOrigins.has(origin)) return new Response("Origin not allowed", { status: 403 });
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);

  try {
    const supabaseUrl = requiredEnv("SUPABASE_URL");
    const anonKey = requiredEnv("SUPABASE_ANON_KEY");
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) fail("Invalid request");
    const input = body as Record<string, unknown>;
    const action = input.action;

    if (action === "create-order") {
      const quantity = getQuantity(input.quantity);
      const coupon = normalizeCoupon(input.coupon);
      const amount = amountFor(quantity, coupon);
      const receipt = `DZ-${crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`;
      const order = await razorpayRequest("/orders", "POST", {
        amount,
        currency: "INR",
        receipt,
        notes: { product: "Rosemary & Rice Water Hair Growth Spray" },
      });
      if (order.amount !== amount || order.currency !== "INR" || order.receipt !== receipt) {
        fail("Payment service returned an invalid order", 502);
      }
      return json({
        keyId: requiredEnv("RAZORPAY_KEY_ID"),
        amount,
        currency: "INR",
        razorpayOrderId: order.id,
        orderCode: receipt,
      }, 200, origin);
    }

    if (action === "verify-payment") {
      const quantity = getQuantity(input.quantity);
      const coupon = normalizeCoupon(input.coupon);
      const expectedAmount = amountFor(quantity, coupon);
      const razorpayOrderId = trimText(input.razorpay_order_id, 100, "payment order");
      const paymentId = trimText(input.razorpay_payment_id, 100, "payment");
      const signature = trimText(input.razorpay_signature, 128, "payment signature");
      const shipping = validateShipping(input);
      if (!await verifySignature(razorpayOrderId, paymentId, signature)) {
        fail("Payment verification failed", 400);
      }

      const [order, payment] = await Promise.all([
        razorpayRequest(`/orders/${encodeURIComponent(razorpayOrderId)}`, "GET"),
        razorpayRequest(`/payments/${encodeURIComponent(paymentId)}`, "GET"),
      ]);
      if (
        order.id !== razorpayOrderId ||
        order.amount !== expectedAmount ||
        order.currency !== "INR" ||
        !/^DZ-[A-F0-9]{16}$/.test(order.receipt || "") ||
        payment.order_id !== razorpayOrderId ||
        payment.amount !== expectedAmount ||
        payment.currency !== "INR"
      ) fail("Payment details do not match this order");

      if (payment.status === "authorized") {
        await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}/capture`, "POST", {
          amount: expectedAmount,
          currency: "INR",
        });
      } else if (payment.status !== "captured") {
        fail("Payment has not been captured");
      }

      const checkedPayment = await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}`, "GET");
      if (checkedPayment.status !== "captured") fail("Payment has not been captured");

      const userId = await getUserId(request, supabaseUrl, anonKey);
      const found = await serviceRequest(
        `orders?payment_id=eq.${encodeURIComponent(paymentId)}&select=order_code`,
        "GET",
      );
      if (Array.isArray(found) && found.length) {
        return json({ success: true, orderCode: found[0].order_code }, 200, origin);
      }

      await serviceRequest("orders", "POST", {
        order_code: order.receipt,
        user_id: userId,
        customer_name: shipping.customer_name,
        phone: shipping.phone,
        address: shipping.address,
        quantity,
        total_price: expectedAmount / 100,
        payment_id: paymentId,
        status: "Confirmed",
        product_name: "Rosemary & Rice Water Hair Growth Spray",
        tracking_id: "Pending",
      });
      return json({ success: true, orderCode: order.receipt }, 200, origin);
    }

    if (action === "submit-review") {
      const orderCode = trimText(input.order_code, 40, "order ID");
      const customerName = trimText(input.customer_name, 100, "name");
      const reviewText = trimText(input.review_text, 2000, "review");
      const rating = input.rating;
      if (!Number.isInteger(rating) || (rating as number) < 1 || (rating as number) > 5) {
        fail("Rating must be between 1 and 5");
      }
      const language = trimText(input.language, 40, "language");
      const matchingOrders = await serviceRequest(
        `orders?order_code=eq.${encodeURIComponent(orderCode)}&select=order_code&limit=1`,
        "GET",
      );
      if (!Array.isArray(matchingOrders) || matchingOrders.length === 0) {
        fail("Order ID could not be verified", 404);
      }
      const priorReviews = await serviceRequest(
        `reviews?order_id=eq.${encodeURIComponent(orderCode)}&select=order_id&limit=1`,
        "GET",
      );
      if (Array.isArray(priorReviews) && priorReviews.length) fail("A review was already submitted for this order", 409);
      await serviceRequest("reviews", "POST", {
        order_id: orderCode,
        customer_name: customerName,
        rating,
        review_text: reviewText,
        language,
        is_verified: false,
        created_at: new Date().toISOString(),
      });
      return json({ success: true }, 200, origin);
    }

    fail("Unknown action");
  } catch (error) {
    const status = Number((error as { status?: number }).status) || 500;
    if (status >= 500) console.error("Checkout function error", error);
    const message = status >= 500 ? "Checkout could not be completed. Please contact support if you were charged." : (error as Error).message;
    return json({ error: message }, status, origin);
  }
});
