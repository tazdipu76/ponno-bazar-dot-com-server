import { Router } from "express";
import { MongoServerError, ObjectId } from "mongodb";
import { authenticateJWT, requireUser, requireSeller, requireApprovedSeller } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, parseObjectId } from "../lib/helpers.js";
import { frontendUrl, getStripe } from "../lib/stripe.js";

const buyerRouter = Router();
const sellerRouter = Router();

// --- Buyer: create order + Stripe Checkout ---
buyerRouter.post("/", authenticateJWT, requireUser, asyncHandler(async (req, res, next) => {
  const { listingId, shippingAddress } = req.body || {};
  const objectId = parseObjectId(listingId);
  if (!objectId || !String(shippingAddress || "").trim()) {
    return res.status(400).json({ error: "Listing and shipping address are required" });
  }
  const stripe = getStripe();
  if (!stripe) return res.status(500).json({ error: "Stripe is not configured" });

  const db = await getDb();
  // Read price and availability from trusted DB, never frontend
  const listing = await db.collection("listings").findOne({
    _id: objectId,
    status: "approved",
    isActive: { $ne: false },
  });
  if (!listing) return res.status(404).json({ error: "Listing is unavailable" });
  if (String(listing.sellerId) === req.userId) return res.status(403).json({ error: "You cannot buy your own listing" });

  const now = new Date();
  const orderDoc = {
    listingId: String(listing._id),
    listingTitle: listing.title,
    listingPrice: listing.price,
    sellerId: listing.sellerId,
    buyerId: req.userId,
    buyerName: req.user.name || "",
    buyerEmail: req.user.email || "",
    amount: listing.price,
    currency: "BDT",
    shippingAddress: String(shippingAddress).trim(),
    status: "pending",
    paymentStatus: "unpaid",
    createdAt: now,
    updatedAt: now,
  };
  const orderResult = await db.collection("orders").insertOne(orderDoc);
  const orderId = String(orderResult.insertedId);

  // Create Stripe Checkout Session
  const origin = frontendUrl();
  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    allowed_payment_method_types: ["card"],
    customer_email: req.user.email,
    line_items: [{
      price_data: {
        currency: "bdt",
        product_data: {
          name: listing.title,
          description: listing.description?.slice(0, 200) || "",
        },
        unit_amount: Math.round(listing.price * 100), // BDT to paisa
      },
      quantity: 1,
    }],
    metadata: {
      orderId,
      listingId: String(listing._id),
      buyerId: req.userId,
      sellerId: listing.sellerId,
      productTitle: listing.title,
      amount: String(listing.price),
      currency: "BDT",
    },
    client_reference_id: orderId,
    success_url: `${origin}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/payment/cancel`,
  });

  // Store payment record (pending verification)
  await db.collection("payments").insertOne({
    orderId,
    transactionId: session.id,
    amount: listing.price,
    method: "stripe",
    status: "pending",
    gatewayResponse: null,
    createdAt: now,
    stripeSessionId: session.id,
  });

  res.status(201).json({ url: session.url, sessionId: session.id, orderId });
}));

// Buyer: list own orders
buyerRouter.get("/my", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ buyerId: req.userId }).sort({ createdAt: -1 }).toArray();
  const counts = { total: orders.length, pending: 0, confirmed: 0, shipped: 0, delivered: 0, cancelled: 0, refunded: 0 };
  for (const o of orders) if (counts[o.status] !== undefined) counts[o.status] += 1;
  res.json({ orders, counts });
}));

// Buyer: get order details
buyerRouter.get("/my/:id", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: objectId, buyerId: req.userId });
  if (!order) return res.status(404).json({ error: "Order not found" });
  const listing = await db.collection("listings").findOne({ _id: new ObjectId(order.listingId) });
  const seller = await db.collection("user").findOne({ _id: new ObjectId(order.sellerId) });
  const payment = await db.collection("payments").findOne({ orderId: String(order._id) });
  const review = await db.collection("reviews").findOne({ orderId: String(order._id) });
  res.json({ order, listing, seller: seller ? { name: seller.name, email: seller.email } : null, payment, review });
}));

// Buyer: mark order as delivered (when confirmed/shipped)
buyerRouter.patch("/my/:id/deliver", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: objectId, buyerId: req.userId });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.paymentStatus !== "paid") return res.status(400).json({ error: "Order must be paid before marking delivered" });
  if (!["confirmed", "shipped"].includes(order.status)) {
    return res.status(400).json({ error: "Only confirmed or shipped orders can be marked delivered" });
  }
  await db.collection("orders").updateOne(
    { _id: objectId, buyerId: req.userId },
    { $set: { status: "delivered", updatedAt: new Date() } },
  );
  res.json({ message: "Order marked as delivered" });
}));

// Seller: list orders received
sellerRouter.get("/sales", authenticateJWT, requireSeller, asyncHandler(async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ sellerId: req.userId }).sort({ createdAt: -1 }).toArray();
  res.json({ orders });
}));

// Seller: mark order as shipped
sellerRouter.patch("/sales/:id/ship", authenticateJWT, requireSeller, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: objectId, sellerId: req.userId });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.status !== "confirmed") return res.status(400).json({ error: "Only confirmed orders can be shipped" });
  await db.collection("orders").updateOne(
    { _id: objectId, sellerId: req.userId },
    { $set: { status: "shipped", updatedAt: new Date() } },
  );
  res.json({ message: "Order marked as shipped" });
}));

// Seller: own purchases
sellerRouter.get("/purchases", authenticateJWT, requireSeller, asyncHandler(async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ buyerId: req.userId }).sort({ createdAt: -1 }).toArray();
  res.json({ orders });
}));

export { buyerRouter as ordersRouter, sellerRouter };
