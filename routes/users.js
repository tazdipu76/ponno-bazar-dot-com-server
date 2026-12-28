import { Router } from "express";
import { ObjectId } from "mongodb";
import { authenticateJWT, requireAdmin, requireSeller } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, escapeRegex, normalizeUser, pagination, pageMeta, userFilter } from "../lib/helpers.js";

const router = Router();

export async function sellerInfo(db, sellerId) {
  if (!sellerId) return null;
  const u = await db.collection("user").findOne(userFilter(sellerId));
  if (!u) return null;
  return {
    id: String(u._id),
    name: u.name || "",
    businessName: u.businessName || null,
    businessDescription: u.businessDescription || null,
    image: u.image || null,
    sellerStatus: u.sellerStatus || null,
  };
}

router.get("/me", authenticateJWT, asyncHandler(async (req, res) => {
  res.json({ user: req.user });
}));

// Whitelisted profile update: role / sellerStatus / blocked can NEVER be changed here.
router.patch("/me", authenticateJWT, asyncHandler(async (req, res) => {
  const allowed = {};
  if (typeof req.body?.name === "string" && req.body.name.trim()) allowed.name = req.body.name.trim().slice(0, 100);
  if (typeof req.body?.image === "string" || req.body.image === null) allowed.image = req.body.image;
  if (typeof req.body?.phone === "string" || req.body.phone === null) allowed.phone = req.body.phone ? req.body.phone.trim().slice(0, 30) : null;
  if (typeof req.body?.address === "string" || req.body.address === null) allowed.address = req.body.address ? req.body.address.trim().slice(0, 200) : null;
  if (req.user.role === "seller" && typeof req.body?.businessName === "string") {
    allowed.businessName = req.body.businessName.trim().slice(0, 120);
  }
  if (req.user.role === "seller" && typeof req.body?.businessDescription === "string") {
    allowed.businessDescription = req.body.businessDescription.trim().slice(0, 500);
  }
  if (!Object.keys(allowed).length) return res.status(400).json({ error: "No updatable fields provided" });
  allowed.updatedAt = new Date();
  const db = await getDb();
  await db.collection("user").updateOne(userFilter(req.userId), { $set: allowed });
  const fresh = normalizeUser(await db.collection("user").findOne(userFilter(req.userId)));
  res.json({ user: fresh });
}));

// Seller: apply to become a seller (pending approval). Creates/updates a seller application.
router.post("/seller-application", authenticateJWT, asyncHandler(async (req, res) => {
  const { businessName, businessDescription, nidOrDocument } = req.body || {};
  if (!String(businessName || "").trim() || !String(businessDescription || "").trim()) {
    return res.status(400).json({ error: "Business name and description are required" });
  }
  const db = await getDb();
  // Lifecycle: only the LATEST application blocks reapplying, and only while
  // it is pending or approved. A rejected application may be followed by a
  // brand-new pending application; the rejected record is kept as history.
  const latest = await db.collection("sellerApplications").findOne(
    { userId: req.userId },
    { sort: { createdAt: -1 } },
  );
  if (latest?.status === "pending") {
    return res.status(409).json({ error: "You already have a pending seller application" });
  }
  if (latest?.status === "approved" || req.user.sellerStatus === "approved") {
    return res.status(409).json({ error: "Your seller account is already approved" });
  }
  const now = new Date();
  const doc = {
    userId: req.userId,
    businessName: String(businessName).trim(),
    businessDescription: String(businessDescription).trim(),
    nidOrDocument: String(nidOrDocument || "").trim() || null,
    status: "pending",
    reviewedBy: null,
    reviewedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  let result;
  try {
    result = await db.collection("sellerApplications").insertOne(doc);
  } catch (e) {
    // Partial unique index ({userId,status:"pending"}) catches repeat/racing submits.
    if (e?.code === 11000) return res.status(409).json({ error: "You already have a pending seller application" });
    throw e;
  }
  // Mark user as seller with pending status
  await db.collection("user").updateOne(
    userFilter(req.userId),
    { $set: { role: "seller", sellerStatus: "pending", updatedAt: now } },
  );
  res.status(201).json({ application: { ...doc, _id: result.insertedId } });
}));

// Seller: get own application status (latest) + full history, newest first
router.get("/seller-application", authenticateJWT, asyncHandler(async (req, res) => {
  const db = await getDb();
  const applications = await db.collection("sellerApplications")
    .find({ userId: req.userId }).sort({ createdAt: -1 }).toArray();
  if (!applications.length) return res.status(404).json({ error: "No seller application found" });
  res.json({ application: applications[0], applications });
}));

// Admin: list/search/filter users + block/unblock.
router.get("/admin/list", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const { page, limit, skip } = pagination(req.query);
  const filter = {};
  if (req.query.role) filter.role = req.query.role;
  if (req.query.sellerStatus) filter.sellerStatus = req.query.sellerStatus;
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    filter.$or = [{ name: rx }, { email: rx }];
  }
  const total = await db.collection("user").countDocuments(filter);
  const docs = await db.collection("user").find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
  res.json({ users: docs.map(normalizeUser), ...pageMeta(total, page, limit) });
}));

router.get("/admin/:id", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const doc = await db.collection("user").findOne(userFilter(req.params.id));
  if (!doc) return res.status(404).json({ error: "User not found" });
  res.json({ user: normalizeUser(doc) });
}));

router.patch("/admin/:id/block", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const isBlocked = Boolean(req.body?.isBlocked);
  if (String(req.params.id) === req.userId && isBlocked) {
    return res.status(400).json({ error: "Admins cannot block themselves" });
  }
  const db = await getDb();
  const r = await db.collection("user").updateOne(
    userFilter(req.params.id),
    { $set: { isBlocked, updatedAt: new Date() } },
  );
  if (!r.matchedCount) return res.status(404).json({ error: "User not found" });
  if (isBlocked) {
    const targetId = String(req.params.id);
    const userIdValues = ObjectId.isValid(targetId)
      ? [targetId, new ObjectId(targetId)]
      : [targetId];
    await db
      .collection("session")
      .deleteMany({ userId: { $in: userIdValues } })
      .catch(() => {});
  }
  res.json({ message: isBlocked ? "User blocked" : "User unblocked" });
}));

// Admin: promote a user to seller
router.patch("/admin/:id/role", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const { role } = req.body || {};
  if (!["user", "seller", "admin"].includes(role)) {
    return res.status(400).json({ error: "Invalid role" });
  }
  const db = await getDb();
  const updates = { role, updatedAt: new Date() };
  if (role === "seller") {
    updates.sellerStatus = "pending";
  }
  const r = await db.collection("user").updateOne(
    userFilter(req.params.id),
    { $set: updates },
  );
  if (!r.matchedCount) return res.status(404).json({ error: "User not found" });
  res.json({ message: `User role updated to ${role}` });
}));

export default router;
