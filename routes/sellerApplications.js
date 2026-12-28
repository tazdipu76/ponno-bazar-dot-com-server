import { Router } from "express";
import { authenticateJWT, requireAdmin } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, notify, parseObjectId, userFilter } from "../lib/helpers.js";

const router = Router();

// Admin: list seller applications with optional status filter
router.get("/admin", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const filter = {};
  if (req.query.status) filter.status = String(req.query.status);
  const apps = await db.collection("sellerApplications").find(filter).sort({ createdAt: -1 }).toArray();
  // Enrich with user info
  const enriched = [];
  for (const app of apps) {
    const u = await db.collection("user").findOne(userFilter(app.userId));
    enriched.push({ ...app, userName: u?.name || "", userEmail: u?.email || "" });
  }
  res.json({ applications: enriched });
}));

// Admin: approve or reject a seller application
router.patch("/admin/:id", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const { status, reviewedBy } = req.body || {};
  if (!["approved", "rejected"].includes(status)) {
    return res.status(400).json({ error: "Status must be 'approved' or 'rejected'" });
  }
  const db = await getDb();
  const oid = parseObjectId(req.params.id);
  const app = await db.collection("sellerApplications").findOne({ _id: oid });
  if (!app) return res.status(404).json({ error: "Application not found" });
  if (app.status !== "pending") {
    return res.status(400).json({ error: "Application already reviewed" });
  }
  const now = new Date();
  await db.collection("sellerApplications").updateOne(
    { _id: oid },
    { $set: { status, reviewedBy: reviewedBy || req.userId, reviewedAt: now, updatedAt: now } },
  );
  // Update user's seller status
  const newSellerStatus = status === "approved" ? "approved" : "rejected";
  await db.collection("user").updateOne(
    userFilter(app.userId),
    { $set: { sellerStatus: newSellerStatus, updatedAt: now } },
  );
  await notify(db, app.userId, "seller_application", "Seller application " + status, "Your seller application was " + status + ".", "/dashboard/seller");
  res.json({ message: `Seller application ${status}` });
}));

// Seller: get own application (latest) + history. authenticateJWT only (not
// requireSeller) so a rejected applicant can still read status and reapply.
router.get("/mine", authenticateJWT, asyncHandler(async (req, res) => {
  const db = await getDb();
  const applications = await db.collection("sellerApplications")
    .find({ userId: req.userId }).sort({ createdAt: -1 }).toArray();
  if (!applications.length) return res.status(404).json({ error: "No seller application found" });
  res.json({ application: applications[0], applications });
}));

export default router;
