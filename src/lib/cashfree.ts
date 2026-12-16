// ---------------------------------------------------------------------------
// Cashfree Payment Gateway — Server-Only Utility
// Creates payment orders and verifies webhook signatures.
// NEVER import this file in client components (browser).
// ---------------------------------------------------------------------------
import crypto from "crypto";
import fs from "fs";
import path from "path";

// ---------------------------------------------------------------------------
// Configuration (dynamically retrieved from environment variables)
// ---------------------------------------------------------------------------
export function getCashfreeConfig() {
  let appId = (process.env.CASHFREE_APP_ID ?? "").trim();
  let secretKey = (process.env.CASHFREE_SECRET_KEY ?? "").trim();

  // Fallback for local development if process was started before .env.local was updated
  if ((!appId || !secretKey) && typeof window === "undefined" && process.env.NODE_ENV !== "test") {
    try {
      const envPath = path.resolve(process.cwd(), ".env.local");
      if (fs.existsSync(envPath)) {
        const content = fs.readFileSync(envPath, "utf-8");
        for (const line of content.split("\n")) {
          const trimmed = line.trim();
          if (!appId && trimmed.startsWith("CASHFREE_APP_ID=")) {
            appId = trimmed.replace("CASHFREE_APP_ID=", "").trim();
          }
          if (!secretKey && trimmed.startsWith("CASHFREE_SECRET_KEY=")) {
            secretKey = trimmed.replace("CASHFREE_SECRET_KEY=", "").trim();
          }
        }
      }
    } catch {}
  }

  let mode = (
    process.env.NEXT_PUBLIC_CASHFREE_MODE ||
    process.env.CASHFREE_MODE ||
    process.env.CASHFREE_ENVIRONMENT ||
    "sandbox"
  )
    .trim()
    .toLowerCase();

  // Smart auto-detection based on production key prefix
  if (secretKey.includes("_prod_") || appId.includes("_prod_")) {
    mode = "production";
  } else if (secretKey.includes("_test_") || appId.startsWith("TEST")) {
    mode = "sandbox";
  }

  const apiBase =
    mode === "production" ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg";

  return { appId, secretKey, mode, apiBase };
}

const API_VERSION = "2023-08-01";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface CreateOrderParams {
  orderId: string;
  orderAmount: number;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerUid: string;
  courseId: string;
  courseTitle: string;
  returnUrl: string;
}

export interface CashfreeOrderResponse {
  cf_order_id: string;
  order_id: string;
  order_status: string;
  payment_session_id: string;
  order_amount: number;
}

export interface CashfreeOrderStatusResponse {
  cf_order_id: string;
  order_id: string;
  order_status: string;
  order_amount: number;
  order_currency: string;
  order_note?: string;
  customer_details?: {
    customer_id?: string;
    customer_name?: string;
    customer_email?: string;
    customer_phone?: string;
  };
  order_tags?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Create Order — calls Cashfree API to create a ₹29 payment order
// ---------------------------------------------------------------------------
export async function createCashfreeOrder(
  params: CreateOrderParams
): Promise<CashfreeOrderResponse> {
  const { appId, secretKey, apiBase } = getCashfreeConfig();

  if (!appId || !secretKey) {
    throw new Error("Cashfree API credentials not configured");
  }

  // Sanitize customer phone for Cashfree requirements (must be 10 digits)
  let phoneDigits = (params.customerPhone || "").replace(/[^0-9]/g, "");
  if (phoneDigits.length > 10 && phoneDigits.startsWith("91")) {
    phoneDigits = phoneDigits.slice(2);
  }
  if (phoneDigits.length !== 10) {
    phoneDigits = "9876543210";
  }

  // Sanitize customer ID (Cashfree strictly requires alphanumeric, underscore, or hyphen)
  const safeCustomerId =
    (params.customerUid || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50) || `user_${Date.now()}`;

  // Sanitize customer name
  const safeCustomerName =
    (params.customerName || "Learner").replace(/[^a-zA-Z0-9 .'-]/g, "").trim() || "Learner";

  // Sanitize order ID
  const safeOrderId =
    (params.orderId || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 45) || `VS_${Date.now()}`;

  // Sanitize customer email
  let email = (params.customerEmail || "").trim();
  if (!email || !email.includes("@")) {
    email = `learner_${safeCustomerId.slice(0, 8)}@veyskill.in`;
  }

  const safeCourseTag = (params.courseId || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);
  const safeUserTag = (params.customerUid || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);

  // Cashfree API strictly requires order_meta.return_url to begin with https:// and use {order_id} placeholder
  let safeReturnUrl = (params.returnUrl || "").trim();
  if (
    !safeReturnUrl ||
    safeReturnUrl.startsWith("http://") ||
    safeReturnUrl.includes("localhost") ||
    safeReturnUrl.includes("127.0.0.1")
  ) {
    safeReturnUrl = `https://veyskill.in/course/${encodeURIComponent(params.courseId)}?payment_status=success&order_id={order_id}`;
  } else if (!safeReturnUrl.includes("{order_id}")) {
    const separator = safeReturnUrl.includes("?") ? "&" : "?";
    safeReturnUrl = `${safeReturnUrl}${separator}order_id={order_id}`;
  }

  const requestBody = {
    order_id: safeOrderId,
    order_amount: params.orderAmount,
    order_currency: "INR",
    customer_details: {
      customer_id: safeCustomerId,
      customer_name: safeCustomerName,
      customer_email: email,
      customer_phone: phoneDigits,
    },
    order_meta: {
      return_url: safeReturnUrl,
    },
    order_note: `VeySkill Certificate: ${(params.courseTitle || "Course").slice(0, 80)}`,
    order_tags: {
      courseId: safeCourseTag,
      customerUid: safeUserTag,
    },
  };

  const response = await fetch(`${apiBase}/orders`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-client-id": appId,
      "x-client-secret": secretKey,
      "x-api-version": API_VERSION,
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const errBody = await response.text();
    console.error("[Cashfree] Order creation failed:", response.status, errBody);
    let errMsg = `Payment setup could not be completed (${response.status}).`;
    try {
      const parsed = JSON.parse(errBody);
      if (parsed.message) {
        errMsg = parsed.message;
      }
    } catch {}
    throw new Error(errMsg);
  }

  return response.json();
}

// ---------------------------------------------------------------------------
// Get Order Status — verify payment on server side
// ---------------------------------------------------------------------------
export async function getCashfreeOrderStatus(
  orderId: string
): Promise<CashfreeOrderStatusResponse> {
  const { appId, secretKey, apiBase } = getCashfreeConfig();

  if (!appId || !secretKey) {
    throw new Error("Cashfree API credentials not configured");
  }

  const safeOrderId = encodeURIComponent(orderId.trim());
  const response = await fetch(`${apiBase}/orders/${safeOrderId}`, {
    method: "GET",
    headers: {
      "x-client-id": appId,
      "x-client-secret": secretKey,
      "x-api-version": API_VERSION,
    },
  });

  if (!response.ok) {
    const errBody = await response.text();
    console.error("[Cashfree] Order status check failed:", response.status, errBody);
    throw new Error(`Cashfree order status check failed: ${response.status}`);
  }

  return response.json();
}

// ---------------------------------------------------------------------------
// Verify Webhook Signature — HMAC-SHA256 tamper-proof verification
// Cashfree signs: timestamp + rawBody → HMAC-SHA256 → Base64
// ---------------------------------------------------------------------------
export function verifyCashfreeWebhookSignature(
  signature: string,
  rawBody: string,
  timestamp: string
): boolean {
  const { secretKey } = getCashfreeConfig();

  if (!secretKey || !signature || !rawBody || !timestamp) {
    return false;
  }

  const signatureData = timestamp + rawBody;
  const expectedSignature = crypto
    .createHmac("sha256", secretKey)
    .update(signatureData)
    .digest("base64");

  // Constant-time comparison to prevent timing attacks
  try {
    return crypto.timingSafeEqual(
      Buffer.from(signature, "base64"),
      Buffer.from(expectedSignature, "base64")
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Generate a unique order ID for each payment
// ---------------------------------------------------------------------------
export function generateOrderId(uid: string, courseId: string): string {
  const timestamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString("hex");
  return `VS_${uid.slice(0, 8)}_${courseId.slice(0, 8)}_${timestamp}_${rand}`;
}
