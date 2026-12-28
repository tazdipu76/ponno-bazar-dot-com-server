import { Router } from "express";
import { MongoServerError } from "mongodb";
import { authenticateJWT, requireUser } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, notify, parseObjectId } from "../lib/helpers.js";
import { getStripe } from "../lib/stripe.js";

export const paymentsRouter = Router();

// Verify a Stripe Checkout Session after redirect. Idempotent and safe to retry.
paymentsRouter.post("/verify", authenticateJWT, requireUser, asyncHandler(async (req, res, next) => {
  const stripe = getStripe();
  if (!stripe) return res.status(500).json({ error: "Stripe is not configured" });

  const { sessionId } = req.body || {};
  if (!sessionId || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
    return res.status(400).json({ error: "Invalid Checkout Session ID" });
  }

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["line_items", "payment_intent"],
    });
  } catch {
    return res.status(400).json({ error: "Checkout session not found" });
  }

  // Security: verify ownership through metadata
  const orderId = session.metadata?.orderId;
  const buyerId = session.metadata?.buyerId;
  if (!orderId || String(buyerId) !== req.userId) {
    return res.status(403).json({ error: "Checkout session does not belong to your order" });
  }

  if (session.payment_status !== "paid") {
    // Record the failed/abandoned attempt (pending -> failed) instead of
    // leaving it pending forever. Idempotent: only pending rows transition.
    try {
      const db0 = await getDb();
      await db0.collection("payments").updateOne(
        { orderId, stripeSessionId: session.id, status: "pending" },
        { $set: { status: "failed", updatedAt: new Date() } },
      );
    } catch { /* best-effort bookkeeping */ }
    return res.status(400).json({ error: "Payment has not been completed" });
  }

  const db = await getDb();
  // Prevent duplicate processing
  const existing = await db.collection("payments").findOne({ orderId, status: "paid" });
  if (existing) {
    return res.json({ verified: true, alreadyVerified: true, orderId });
  }

  // Validate amount and currency from Stripe (trusted source)
  const lineItem = session.line_items?.data?.[0];
  if (!lineItem) return res.status(400).json({ error: "No line items in session" });

  const order = await db.collection("orders").findOne({ _id: parseObjectId(orderId) });
  if (!order) return res.status(404).json({ error: "Order not found" });
  // Defense in depth: the order itself must belong to the verified caller,
  // not only the session metadata (which Stripe echoes from checkout creation).
  if (String(order.buyerId) !== req.userId) {
    return res.status(403).json({ error: "Checkout session does not belong to your order" });
  }

  // Validate amount matches
  const amountCents = lineItem.amount_total || 0;
  const expectedAmountCents = Math.round(Number(order.amount) * 100);
  if (amountCents !== expectedAmountCents) {
    return res.status(400).json({ error: "Amount mismatch" });
  }
  if (session.currency !== "bdt") {
    return res.status(400).json({ error: "Currency mismatch" });
  }

  const paymentIntent = session.payment_intent;
  const pi = typeof paymentIntent === "object" ? paymentIntent : null;

  // Update the pending payment created at checkout (idempotent, retry-safe).
  const upd = await db.collection("payments").updateOne(
    { orderId, stripeSessionId: session.id, status: "pending" },
    { $set: { status: "paid", amount: order.amount, gatewayResponse: { paymentStatus: session.payment_status, paymentIntentId: pi?.id || null, currency: session.currency }, updatedAt: new Date() } },
  );
  if (!upd.matchedCount) {
    try {
      await db.collection("payments").insertOne({ orderId, transactionId: session.id, amount: order.amount, method: "stripe", status: "paid", gatewayResponse: { paymentStatus: session.payment_status, paymentIntentId: pi?.id || null, currency: session.currency }, createdAt: new Date(), stripeSessionId: session.id });
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) return res.json({ verified: true, alreadyVerified: true, orderId });
      throw err;
    }
  }

  // Update order
  await db.collection("orders").updateOne(
    { _id: order._id },
    { $set: { paymentStatus: "paid", status: "confirmed", updatedAt: new Date() } },
  );
  // Mark the listing sold so it cannot be purchased again, and notify buyer.
  await db.collection("listings").updateOne(
    { _id: parseObjectId(order.listingId), status: "approved" },
    { $set: { status: "sold", updatedAt: new Date() } },
  ).catch(() => {});
  await notify(db, order.buyerId, "payment_success", "Payment successful",
    `Payment for "${order.listingTitle || "your order"}" was confirmed. The seller will ship it soon.`,
    `/dashboard/user/orders/${order._id}`);

  res.json({ verified: true, alreadyVerified: false, orderId, status: "confirmed" });
}));

// Protected: get payment status for an order
paymentsRouter.get("/status/:orderId", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const db = await getDb();
  const payment = await db.collection("payments").findOne({ orderId: String(req.params.orderId) });
  if (!payment) return res.status(404).json({ error: "Payment record not found" });
  // Ownership check
  const order = await db.collection("orders").findOne({ _id: parseObjectId(String(req.params.orderId)) });
  if (!order || String(order.buyerId) !== req.userId) {
    return res.status(403).json({ error: "Not your order" });
  }
  res.json({ payment });
}));

export default paymentsRouter;
