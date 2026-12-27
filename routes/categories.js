import { Router } from "express";
import { authenticateJWT, requireAdmin } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { ObjectId } from "mongodb";
import { asyncHandler, escapeRegex, pagination, pageMeta, parseObjectId } from "../lib/helpers.js";
function catFilter(id) { const o = parseObjectId(id); return o ? { _id: o } : { _id: String(id) }; }

const router = Router();

// Public: list active categories
router.get("/", asyncHandler(async (req, res) => {
  const db = await getDb();
  const { page, limit, skip } = pagination(req.query, 100);
  const filter = { isActive: { $ne: false } };
  if (req.query.search) {
    filter.name = { $regex: escapeRegex(req.query.search), $options: "i" };
  }
  const total = await db.collection("categories").countDocuments(filter);
  const docs = await db.collection("categories")
    .find(filter)
    .sort({ name: 1 })
    .skip(skip)
    .limit(limit)
    .toArray();
  res.json({ categories: docs, ...pageMeta(total, page, limit) });
}));

// Public: get one category
router.get("/:id", asyncHandler(async (req, res) => {
  const db = await getDb();
  const doc = await db.collection("categories").findOne(catFilter(req.params.id));
  if (!doc) return res.status(404).json({ error: "Category not found" });
  res.json({ category: doc });
}));

// Admin: create category
router.post("/", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const { name, description, image } = req.body || {};
  if (!String(name || "").trim()) return res.status(400).json({ error: "Category name is required" });
  const db = await getDb();
  const exists = await db.collection("categories").findOne({ name: String(name).trim() });
  if (exists) return res.status(409).json({ error: "Category already exists" });
  const now = new Date();
  const doc = {
    name: String(name).trim(),
    description: String(description || "").trim(),
    image: String(image || "").trim() || null,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.collection("categories").insertOne(doc);
  res.status(201).json({ category: { ...doc, _id: result.insertedId } });
}));

// Admin: update category
router.patch("/:id", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const updates = { updatedAt: new Date() };
  if (typeof req.body.name === "string" && req.body.name.trim()) updates.name = req.body.name.trim();
  if (typeof req.body.description === "string") updates.description = req.body.description.trim();
  if (typeof req.body.image === "string" || req.body.image === null) updates.image = req.body.image || null;
  if (typeof req.body.isActive === "boolean") updates.isActive = req.body.isActive;
  if (Object.keys(updates).length === 1) return res.status(400).json({ error: "No updatable fields provided" });
  const r = await db.collection("categories").updateOne(catFilter(req.params.id), { $set: updates });
  if (!r.matchedCount) return res.status(404).json({ error: "Category not found" });
  res.json({ message: "Category updated" });
}));

// Admin: delete category (only if no listings reference it)
router.delete("/:id", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const listingCount = await db.collection("listings").countDocuments({ categoryId: String(req.params.id) });
  if (listingCount > 0) {
    return res.status(400).json({ error: "Cannot delete category referenced by active listings" });
  }
  const r = await db.collection("categories").deleteOne(catFilter(req.params.id));
  if (!r.deletedCount) return res.status(404).json({ error: "Category not found" });
  res.json({ message: "Category deleted" });
}));

export default router;
