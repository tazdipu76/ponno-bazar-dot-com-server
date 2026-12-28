import { Router } from "express";
import { MongoServerError, ObjectId } from "mongodb";
import { authenticateJWT, requireAdmin, requireSeller, requireUser } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, escapeRegex, normalizeUser, notify, pageMeta, pagination, parseObjectId, userFilter } from "../lib/helpers.js";
import { uploadToImgBB, imageUpload } from "../lib/imgbb.js";

export const reviewsRouter = Router();
export const wishlistRouter = Router();
export const notificationsRouter = Router();
export const analyticsRouter = Router();
export const adminRouter = Router();

// ---------- Reviews ----------
reviewsRouter.get("/listing/:listingId", asyncHandler(async (req, res) => {
  const db = await getDb();
  const reviews = await db.collection("reviews").find({ listingId: String(req.params.listingId) }).sort({ createdAt: -1 }).toArray();
  const avg = reviews.length ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) * 10) / 10 : null;
  res.json({ reviews, average: avg, count: reviews.length });
}));
reviewsRouter.get("/my", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const db = await getDb();
  const reviews = await db.collection("reviews").find({ reviewerId: req.userId }).sort({ createdAt: -1 }).toArray();
  res.json({ reviews });
}));
reviewsRouter.post("/", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const { orderId, rating, comment } = req.body || {};
  const r = Number(rating);
  if (!parseObjectId(orderId) || Number.isNaN(r) || r < 1 || r > 5) return res.status(400).json({ error: "Valid order and rating (1-5) are required" });
  const db = await getDb();
  const order = await db.collection("orders").findOne({ _id: parseObjectId(orderId), buyerId: req.userId });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.status !== "delivered") return res.status(400).json({ error: "Only delivered orders can be reviewed" });
  const doc = { orderId: String(order._id), reviewerId: req.userId, reviewerName: req.user.name || "", sellerId: order.sellerId, listingId: order.listingId, rating: Math.round(r), comment: String(comment || "").slice(0, 500), createdAt: new Date() };
  try { const x = await db.collection("reviews").insertOne(doc); return res.status(201).json({ review: { ...doc, _id: x.insertedId } }); }
  catch (e) { if (e instanceof MongoServerError && e.code === 11000) return res.status(409).json({ error: "You have already reviewed this order" }); throw e; }
}));

// ---------- Wishlist ----------
// Toggle helper: rejects ADDING a listing owned by the caller (identity comes
// from the verified JWT via req.userId, owner from the DB — never the client).
// Removing an already-wishlisted item is always allowed (legacy cleanup).
async function toggleWishlist(db, req, oid) {
  const listing = await db.collection("listings").findOne({ _id: oid });
  if (!listing) return { status: 404, body: { error: "Listing not found" } };
  const set = new Set((req.user.wishlist || []).map(String));
  const key = String(oid);
  const adding = !set.has(key);
  if (adding && String(listing.sellerId) === req.userId) {
    return { status: 403, body: { error: "You cannot add your own product to your wishlist.", code: "OWN_PRODUCT" } };
  }
  adding ? set.add(key) : set.delete(key);
  const next = [...set];
  await db.collection("user").updateOne(userFilter(req.userId), { $set: { wishlist: next, favorites: next, updatedAt: new Date() } });
  return { status: 200, body: { wishlist: next, favorites: next, isWishlist: adding, isFavorite: adding } };
}
wishlistRouter.get("/", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const db = await getDb();
  const ids = (req.user.wishlist || req.user.favorites || []).map((f) => parseObjectId(f)).filter(Boolean);
  const listings = ids.length ? await db.collection("listings").find({ _id: { $in: ids } }).toArray() : [];
  res.json({ listings, wishlist: req.user.wishlist || [] });
}));
wishlistRouter.post("/:listingId", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const oid = parseObjectId(req.params.listingId); if (!oid) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const r = await toggleWishlist(db, req, oid);
  res.status(r.status).json(r.body);
}));
wishlistRouter.get("/favorites", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const db = await getDb();
  const ids = (req.user.wishlist || []).map(parseObjectId).filter(Boolean);
  res.json({ listings: ids.length ? await db.collection("listings").find({ _id: { $in: ids } }).toArray() : [], favorites: req.user.wishlist || [] });
}));
wishlistRouter.post("/favorites/:id", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const oid = parseObjectId(req.params.id); if (!oid) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const r = await toggleWishlist(db, req, oid);
  res.status(r.status).json(r.body);
}));

// ---------- Notifications ----------
notificationsRouter.get("/", authenticateJWT, asyncHandler(async (req, res) => {
  const db = await getDb();
  const docs = await db.collection("notifications").find({ userId: req.userId }).sort({ createdAt: -1 }).limit(50).toArray();
  res.json({ notifications: docs, unread: docs.filter((d) => !d.isRead).length });
}));
notificationsRouter.patch("/:id/read", authenticateJWT, asyncHandler(async (req, res) => {
  const db = await getDb();
  await db.collection("notifications").updateOne({ _id: parseObjectId(req.params.id), userId: req.userId }, { $set: { isRead: true } });
  res.json({ message: "Marked read" });
}));
notificationsRouter.patch("/read-all", authenticateJWT, asyncHandler(async (req, res) => {
  const db = await getDb();
  await db.collection("notifications").updateMany({ userId: req.userId }, { $set: { isRead: true } });
  res.json({ message: "All marked read" });
}));

// ---------- Analytics ----------
async function monthly(db, coll, match, field = "createdAt") {
  return db.collection(coll).aggregate([
    { $match: match },
    { $group: { _id: { $dateToString: { format: "%Y-%m", date: `$${field}` } }, count: { $sum: 1 }, amount: { $sum: { $ifNull: ["$amount", 0] } } } },
    { $sort: { _id: 1 } }, { $limit: 12 },
  ]).toArray();
}
analyticsRouter.get("/admin", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const [totalUsers, totalSellers, pendingSellers, approvedSellers, totalListings, totalOrders, paidAgg, monthlyOrders, monthlyListings, listingStatus, popularCats] = await Promise.all([
    db.collection("user").countDocuments(), db.collection("user").countDocuments({ role: "seller" }),
    db.collection("user").countDocuments({ sellerStatus: "pending" }), db.collection("user").countDocuments({ sellerStatus: "approved" }),
    db.collection("listings").countDocuments(), db.collection("orders").countDocuments(),
    db.collection("orders").aggregate([{ $match: { paymentStatus: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
    monthly(db, "orders", {}), monthly(db, "listings", {}),
    db.collection("listings").aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
    db.collection("listings").aggregate([{ $group: { _id: "$categoryName", count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 6 }]).toArray(),
  ]);
  res.json({ totalUsers, totalSellers, pendingSellers, approvedSellers, totalListings, totalOrders, totalRevenue: paidAgg[0]?.total || 0, monthlyOrders, monthlyListings, listingStatus, popularCategories: popularCats });
}));
analyticsRouter.get("/seller", authenticateJWT, requireSeller, asyncHandler(async (req, res) => {
  const db = await getDb(); const m = { sellerId: req.userId };
  const [total, active, pending, sold, orders, revenue, monthlySales] = await Promise.all([
    db.collection("listings").countDocuments(m), db.collection("listings").countDocuments({ ...m, status: "approved" }),
    db.collection("listings").countDocuments({ ...m, status: "pending" }), db.collection("listings").countDocuments({ ...m, status: "sold" }),
    db.collection("orders").countDocuments(m),
    db.collection("orders").aggregate([{ $match: { ...m, paymentStatus: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
    monthly(db, "orders", { sellerId: req.userId, paymentStatus: "paid" }),
  ]);
  const pendingShipments = await db.collection("orders").countDocuments({ sellerId: req.userId, status: "confirmed" });
  const recentOrders = await db.collection("orders").find(m).sort({ createdAt: -1 }).limit(5).toArray();
  res.json({ totalListings: total, activeListings: active, pendingListings: pending, soldListings: sold, totalOrders: orders, totalRevenue: revenue[0]?.total || 0, pendingShipments, monthlySales, recentOrders });
}));
analyticsRouter.get("/user", authenticateJWT, requireUser, asyncHandler(async (req, res) => {
  const db = await getDb();
  const orders = await db.collection("orders").find({ buyerId: req.userId }).sort({ createdAt: -1 }).limit(10).toArray();
  const totalSpent = await db.collection("orders").aggregate([{ $match: { buyerId: req.userId, paymentStatus: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray();
  const reviews = await db.collection("reviews").find({ reviewerId: req.userId }).sort({ createdAt: -1 }).limit(5).toArray();
  res.json({ totalOrders: await db.collection("orders").countDocuments({ buyerId: req.userId }), totalSpent: totalSpent[0]?.total || 0, wishlistCount: (req.user.wishlist || []).length, recentOrders: orders, recentReviews: reviews });
}));

// ---------- Admin (orders/transactions/reviews/categories via listings/categories routers) ----------
adminRouter.use(authenticateJWT, requireAdmin);
adminRouter.get("/orders", asyncHandler(async (req, res) => {
  const db = await getDb(); const q = {};
  if (req.query.status) q.status = req.query.status;
  if (req.query.paymentStatus) q.paymentStatus = req.query.paymentStatus;
  if (req.query.sellerId) q.sellerId = String(req.query.sellerId);
  if (req.query.buyerId) q.buyerId = String(req.query.buyerId);
  if (req.query.from || req.query.to) {
    q.createdAt = {};
    const from = req.query.from ? new Date(req.query.from) : null;
    const to = req.query.to ? new Date(req.query.to) : null;
    if (from && !Number.isNaN(from.getTime())) q.createdAt.$gte = from;
    if (to && !Number.isNaN(to.getTime())) q.createdAt.$lte = to;
    if (!Object.keys(q.createdAt).length) delete q.createdAt;
  }
  if (req.query.search) q.$or = [{ _id: req.query.search }, { buyerEmail: { $regex: escapeRegex(req.query.search), $options: "i" } }, { listingTitle: { $regex: escapeRegex(req.query.search), $options: "i" } }];
  const orders = await db.collection("orders").find(q).sort({ createdAt: -1 }).limit(200).toArray();
  res.json({ orders });
}));
adminRouter.get("/orders/:id", asyncHandler(async (req, res) => {
  const db = await getDb(); const o = await db.collection("orders").findOne({ _id: parseObjectId(req.params.id) });
  if (!o) return res.status(404).json({ error: "Order not found" }); res.json({ order: o });
}));
adminRouter.patch("/orders/:id/refund", asyncHandler(async (req, res) => {
  const db = await getDb(); const oid = parseObjectId(req.params.id);
  const o = await db.collection("orders").findOne({ _id: oid }); if (!o) return res.status(404).json({ error: "Order not found" });
  if (!["confirmed", "shipped"].includes(o.status)) return res.status(400).json({ error: "Only confirmed/shipped orders can be refunded" });
  await db.collection("orders").updateOne({ _id: oid }, { $set: { status: "refunded", paymentStatus: "refunded", updatedAt: new Date() } });
  await notify(db, o.buyerId, "refund", "Refund issued", `Order ${oid} was refunded.`, `/dashboard/user/orders/${oid}`);
  res.json({ message: "Refund processed" });
}));
adminRouter.get("/transactions", asyncHandler(async (req, res) => {
  const db = await getDb(); const payments = await db.collection("payments").find({}).sort({ createdAt: -1 }).limit(200).toArray();
  const enriched = [];
  for (const p of payments) { const o = await db.collection("orders").findOne({ _id: parseObjectId(p.orderId) }); enriched.push({ ...p, buyer: o?.buyerName, sellerId: o?.sellerId }); }
  res.json({ transactions: enriched, payments: enriched });
}));
adminRouter.get("/reviews", asyncHandler(async (req, res) => {
  const db = await getDb(); res.json({ reviews: await db.collection("reviews").find({}).sort({ createdAt: -1 }).limit(200).toArray() });
}));
adminRouter.delete("/reviews/:id", asyncHandler(async (req, res) => {
  const db = await getDb(); const r = await db.collection("reviews").deleteOne({ _id: parseObjectId(req.params.id) });
  if (!r.deletedCount) return res.status(404).json({ error: "Review not found" }); res.json({ message: "Review removed" });
}));
adminRouter.get("/sellers", asyncHandler(async (req, res) => {
  const db = await getDb(); const { page, limit, skip } = pagination(req.query); const q = { role: "seller" };
  if (req.query.status) q.sellerStatus = req.query.status;
  const total = await db.collection("user").countDocuments(q);
  const users = await db.collection("user").find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
  res.json({ users: users.map(normalizeUser), sellers: users.map(normalizeUser), ...pageMeta(total, page, limit) });
}));
adminRouter.patch("/sellers/:id/suspend", asyncHandler(async (req, res) => {
  const db = await getDb(); const banned = Boolean(req.body?.isBanned ?? req.body?.isBlocked);
  await db.collection("user").updateOne(userFilter(req.params.id), { $set: { isBanned: banned, isBlocked: banned, updatedAt: new Date() } });
  res.json({ message: banned ? "Seller suspended" : "Seller reactivated" });
}));
