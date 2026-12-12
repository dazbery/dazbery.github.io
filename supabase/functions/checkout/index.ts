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
  if (!/^[A-Z0-9_-]{3,40}$/.test(coupon)) fail("Invalid coupon code");
  return coupon;
};

const BASE_PRICE_PAISE = 37900; // ₹379 sale price, rounded to whole rupees
const amountFor = (quantity: number, discountPerItem: number) =>
  quantity * (BASE_PRICE_PAISE - discountPerItem * 100);

const validateShipping = (body: Record<string, unknown>) => {
  const customer_name = trimText(body.customer_name, 100, "name");
  const phone = trimText(body.phone, 24, "phone");
  if (!/^[+()\d\s.-]{8,24}$/.test(phone)) fail("Invalid phone number");
  const street = trimText(body.address, 250, "address");
  const pin = trimText(body.pin, 6, "PIN code");
  if (!/^\d{6}$/.test(pin)) fail("PIN code must contain 6 digits");
  const city = trimText(body.city, 80, "city");
  const state = trimText(body.state, 80, "state");
  const address = `${street}, ${city} - ${pin}, ${state}`;
  if (address.length > 500) fail("Address is too long");
  return { customer_name, phone, address };
};

const hmacHex = async (secret: string, message: string) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const safeEqual = (left: string, right: string) => {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
};

const verifyPaymentSignature = async (orderId: string, paymentId: string, signature: string) => {
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = await hmacHex(
    requiredEnv("RAZORPAY_KEY_SECRET"),
    `${orderId}|${paymentId}`,
  );
  return safeEqual(expected, signature.toLowerCase());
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

const loadCoupon = async (rawCode: unknown) => {
  const code = normalizeCoupon(rawCode);
  if (!code) return null;
  const rows = await serviceRequest(
    `creator_coupons?code=eq.${encodeURIComponent(code)}&active=eq.true&select=code,creator_name,discount_amount&limit=1`,
    "GET",
  );
  const record = Array.isArray(rows) ? rows[0] : null;
  if (!record) fail("Invalid coupon code");
  const discountAmount = Number(record.discount_amount);
  if (!Number.isInteger(discountAmount) || discountAmount <= 0 || discountAmount * 100 >= BASE_PRICE_PAISE) {
    fail("Coupon configuration is invalid", 500);
  }
  return {
    code: record.code as string,
    creatorName: record.creator_name as string,
    discountAmount,
  };
};

const getUserId = async (request: Request) => {
  const authorization = request.headers.get("Authorization");
  if (!authorization) return null;
  if (!authorization.startsWith("Bearer ")) fail("Invalid login session", 401);
  const url = requiredEnv("SUPABASE_URL");
  const anonKey = requiredEnv("SUPABASE_ANON_KEY");
  const response = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: authorization },
  });
  if (!response.ok) fail("Invalid login session", 401);
  const user = await response.json();
  return typeof user.id === "string" ? user.id : fail("Invalid login session", 401);
};

const finalizePayment = async (orderId: string, paymentId: string) => {
  const sessions = await serviceRequest(
    `checkout_sessions?razorpay_order_id=eq.${encodeURIComponent(orderId)}&select=*&limit=1`,
    "GET",
  );
  const session = Array.isArray(sessions) ? sessions[0] : null;
  if (!session) fail("Checkout session not found", 404);

  const existing = await serviceRequest(
    `orders?payment_id=eq.${encodeURIComponent(paymentId)}&select=order_code&limit=1`,
    "GET",
  );
  if (Array.isArray(existing) && existing.length) {
    return { orderCode: existing[0].order_code, alreadySaved: true };
  }

  const [order, payment] = await Promise.all([
    razorpayRequest(`/orders/${encodeURIComponent(orderId)}`, "GET"),
    razorpayRequest(`/payments/${encodeURIComponent(paymentId)}`, "GET"),
  ]);
  if (
    order.id !== orderId ||
    order.amount !== session.amount ||
    order.currency !== "INR" ||
    order.receipt !== session.order_code ||
    payment.order_id !== orderId ||
    payment.amount !== session.amount ||
    payment.currency !== "INR"
  ) fail("Payment details do not match this order");

  if (payment.status === "authorized") {
    await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}/capture`, "POST", {
      amount: session.amount,
      currency: "INR",
    });
  } else if (payment.status !== "captured") {
    fail("Payment has not been captured");
  }

  const checkedPayment = await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}`, "GET");
  if (checkedPayment.status !== "captured") fail("Payment has not been captured");

  await serviceRequest("orders", "POST", {
    order_code: session.order_code,
    user_id: session.user_id,
    customer_name: session.customer_name,
    phone: session.phone,
    address: session.address,
    quantity: session.quantity,
    total_price: session.amount / 100,
    payment_id: paymentId,
    status: "Confirmed",
    product_name: "Rosemary & Rice Water Hair Growth Spray",
    coupon_code: session.coupon || null,
    tracking_id: "Pending",
  });
  await serviceRequest(
    `checkout_sessions?razorpay_order_id=eq.${encodeURIComponent(orderId)}`,
    "PATCH",
    { status: "paid", payment_id: paymentId, updated_at: new Date().toISOString() },
  );
  return { orderCode: session.order_code, alreadySaved: false };
};

const handleWebhook = async (request: Request) => {
  const rawBody = await request.text();
  const signature = request.headers.get("X-Razorpay-Signature") || "";
  if (!/^[a-f0-9]{64}$/i.test(signature)) return new Response("Invalid signature", { status: 401 });
  const expected = await hmacHex(requiredEnv("RAZORPAY_WEBHOOK_SECRET"), rawBody);
  if (!safeEqual(expected, signature.toLowerCase())) {
    return new Response("Invalid signature", { status: 401 });
  }

  const event = JSON.parse(rawBody);
  if (event.event !== "payment.captured" && event.event !== "payment.authorized") {
    return new Response("Ignored", { status: 200 });
  }
  const payment = event.payload?.payment?.entity;
  if (!payment?.order_id || !payment?.id) return new Response("Missing payment details", { status: 400 });
  await finalizePayment(payment.order_id, payment.id);
  return new Response("OK", { status: 200 });
};

Deno.serve(async (request: Request) => {
  const path = new URL(request.url).pathname;
  if (path.endsWith("/webhook")) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    try {
      return await handleWebhook(request);
    } catch (error) {
      console.error("Razorpay webhook processing failed", error);
      return new Response("Webhook processing failed", { status: 500 });
    }
  }

  const origin = request.headers.get("Origin") || "";
  if (!allowedOrigins.has(origin)) return new Response("Origin not allowed", { status: 403 });
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);

  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) fail("Invalid request");
    const input = body as Record<string, unknown>;

    if (input.action === "validate-coupon") {
      const coupon = await loadCoupon(input.coupon);
      if (!coupon) fail("Invalid coupon code");
      return json({
        code: coupon.code,
        creatorName: coupon.creatorName,
        discountAmount: coupon.discountAmount,
      }, 200, origin);
    }

    if (input.action === "create-order") {
      const quantity = getQuantity(input.quantity);
      const coupon = await loadCoupon(input.coupon);
      const couponCode = coupon?.code || "";
      const shipping = validateShipping(input);
      const amount = amountFor(quantity, coupon?.discountAmount || 0);
      const userId = await getUserId(request);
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
      await serviceRequest("checkout_sessions", "POST", {
        razorpay_order_id: order.id,
        order_code: receipt,
        user_id: userId,
        customer_name: shipping.customer_name,
        phone: shipping.phone,
        address: shipping.address,
        quantity,
        coupon: couponCode,
        amount,
        status: "pending",
      });
      return json({
        keyId: requiredEnv("RAZORPAY_KEY_ID"),
        amount,
        currency: "INR",
        razorpayOrderId: order.id,
      }, 200, origin);
    }

    if (input.action === "verify-payment") {
      const orderId = trimText(input.razorpay_order_id, 100, "payment order");
      const paymentId = trimText(input.razorpay_payment_id, 100, "payment");
      const signature = trimText(input.razorpay_signature, 128, "payment signature");
      if (!await verifyPaymentSignature(orderId, paymentId, signature)) {
        fail("Payment verification failed", 400);
      }
      const result = await finalizePayment(orderId, paymentId);
      return json({ success: true, orderCode: result.orderCode }, 200, origin);
    }

    if (input.action === "submit-review") {
      const orderCode = trimText(input.order_code, 40, "order ID");
      const customerName = trimText(input.customer_name, 100, "name");
      const reviewText = trimText(input.review_text, 2000, "review");
      const rating = input.rating;
      if (!Number.isInteger(rating) || (rating as number) < 1 || (rating as number) > 5) {
        fail("Rating must be between 1 and 5");
      }
      const language = trimText(input.language, 40, "language");
      const matchingOrders = await serviceRequest(
        `orders?order_code=eq.${encodeURIComponent(orderCode)}&select=order_code,customer_name,status&limit=1`,
        "GET",
      );
      const matchingOrder = Array.isArray(matchingOrders) ? matchingOrders[0] : null;
      if (
        !matchingOrder ||
        matchingOrder.status !== "Delivered" ||
        typeof matchingOrder.customer_name !== "string" ||
        matchingOrder.customer_name.trim().toLowerCase() !== customerName.trim().toLowerCase()
      ) {
        fail("Reviews are available only for delivered orders with matching customer details", 403);
      }
      const priorReviews = await serviceRequest(
        `reviews?order_id=eq.${encodeURIComponent(orderCode)}&select=order_id&limit=1`,
        "GET",
      );
      if (Array.isArray(priorReviews) && priorReviews.length) {
        fail("A review was already submitted for this order", 409);
      }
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
    const message = status >= 500
      ? "Checkout could not be completed. Please contact support if you were charged."
      : (error as Error).message;
    return json({ error: message }, status, origin);
  }
});
