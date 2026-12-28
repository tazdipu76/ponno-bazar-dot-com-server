import { Router } from "express";
import { ObjectId } from "mongodb";
import { authenticateJWT, requireSeller, requireApprovedSeller, requireAdmin } from "../lib/auth.js";
import { getDb } from "../lib/db.js";
import { asyncHandler, escapeRegex, notify, pagination, pageMeta, parseObjectId, sellerInfo, userFilter } from "../lib/helpers.js";
import { imageUpload, uploadErrorResponse, uploadToImgBB } from "../lib/imgbb.js";
import { moderateText } from "../lib/moderation.js";

const router = Router();
const LISTING_CONDITIONS = new Set(["new", "like-new", "used", "refurbished"]);
const LISTING_STATUSES = new Set(["pending", "approved", "rejected", "sold", "active"]);
const MAX_NEW_IMAGES = 5;

// Image URL option (alternative to ImgBB file upload): collect imageUrl /
// imageUrls multipart fields and validate each as a credential-free http(s)
// URL. Returns { urls } or { error } — never trusts raw client input.
function parseImageUrls(body) {
  const raw = [];
  if (typeof body?.imageUrl === "string" && body.imageUrl.trim()) raw.push(body.imageUrl.trim());
  const multi = body?.imageUrls;
  if (Array.isArray(multi)) raw.push(...multi.map((v) => String(v).trim()).filter(Boolean));
  else if (typeof multi === "string" && multi.trim()) raw.push(multi.trim());
  if (raw.length > MAX_NEW_IMAGES) return { error: `You can add up to ${MAX_NEW_IMAGES} image URLs` };
  for (const u of raw) {
    if (u.length > 2048) return { error: "An image URL is too long" };
    try {
      const parsed = new URL(u);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
        return { error: "Image URLs must be valid http(s) links without credentials" };
      }
    } catch {
      return { error: "Invalid image URL" };
    }
  }
  return { urls: raw };
}

// --- Public: browse approved/active listings ---
router.get("/", asyncHandler(async (req, res) => {
  const db = await getDb();
  const { page, limit, skip } = pagination(req.query);
  const query = { status: "approved", isActive: { $ne: false } };
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    query.$or = [{ title: rx }, { description: rx }];
  }
  if (req.query.categoryId) query.categoryId = String(req.query.categoryId);
  if (req.query.condition && LISTING_CONDITIONS.has(req.query.condition)) query.condition = req.query.condition;
  if (req.query.location) query.location = { $regex: escapeRegex(req.query.location), $options: "i" };
  if (req.query.minPrice || req.query.maxPrice) {
    query.price = {};
    if (req.query.minPrice) query.price.$gte = Number(req.query.minPrice);
    if (req.query.maxPrice) query.price.$lte = Number(req.query.maxPrice);
  }

  let sort = { createdAt: -1 };
  if (req.query.sort === "price_asc") sort = { price: 1 };
  else if (req.query.sort === "price_desc") sort = { price: -1 };
  else if (req.query.sort === "views_desc") sort = { views: -1 };

  const total = await db.collection("listings").countDocuments(query);
  const items = await db.collection("listings").find(query).sort(sort).skip(skip).limit(limit).toArray();

  // Enrich with seller name
  const enriched = [];
  for (const item of items) {
    const s = await sellerInfo(db, item.sellerId);
    enriched.push({ ...item, sellerName: s?.name || s?.businessName || "Unknown Seller" });
  }
  res.json({ listings: enriched, ...pageMeta(total, page, limit) });
}));

// Public: get one listing by ID
router.get("/:id", asyncHandler(async (req, res, next) => {
  if (req.params.id === "mine" || req.params.id === "admin") return next();
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid listing ID" });
  const db = await getDb();
  const item = await db.collection("listings").findOne({ _id: objectId, status: "approved" });
  if (!item) return res.status(404).json({ error: "Listing not found" });
  // Increment view count
  await db.collection("listings").updateOne({ _id: objectId }, { $inc: { views: 1 } });
  const [seller] = await Promise.all([sellerInfo(db, item.sellerId)]);
  res.json({ listing: { ...item, sellerName: seller?.name || seller?.businessName || "Unknown Seller" } });
}));

// Seller: create a listing (pending approval)
router.post("/", authenticateJWT, requireApprovedSeller, imageUpload.array("images", 5), asyncHandler(async (req, res) => {
  const { title, description, categoryId, condition, price, location } = req.body || {};
  if (!String(title || "").trim() || !String(description || "").trim()) {
    return res.status(400).json({ error: "Title and description are required" });
  }
  if (!categoryId) return res.status(400).json({ error: "Category is required" });
  if (!condition || !LISTING_CONDITIONS.has(condition)) return res.status(400).json({ error: "Invalid condition" });
  const parsedPrice = Number(price);
  if (Number.isNaN(parsedPrice) || parsedPrice <= 0) return res.status(400).json({ error: "Valid price is required" });
  if (!String(location || "").trim()) return res.status(400).json({ error: "Location is required" });

  // Content moderation on seller text (title/description). BLOCK-level
  // abuse/harassment/threats are rejected; WARN/REVIEW still go through the
  // normal admin pending-approval queue. Normal product text is unaffected.
  const mod = moderateText(`${title}\n${description}`);
  if (mod.action === "BLOCK") {
    return res.status(400).json({
      error: mod.message,
      moderation: { category: mod.category, action: mod.action },
    });
  }

  const db = await getDb();
  // Verify category exists
  const cat = await db.collection("categories").findOne({ name: String(categoryId).trim() });
  if (!cat) return res.status(400).json({ error: "Invalid category" });

  // Image source: uploaded files (ImgBB) and/or validated external URLs.
  // The frontend sends only one source; combined total is capped regardless.
  const parsedUrls = parseImageUrls(req.body);
  if (parsedUrls.error) return res.status(400).json({ error: parsedUrls.error });
  if ((req.files?.length || 0) + parsedUrls.urls.length > MAX_NEW_IMAGES) {
    return res.status(400).json({ error: `You can add up to ${MAX_NEW_IMAGES} images` });
  }

  const imageUrls = [];
  try {
    for (const file of (req.files || [])) {
      const url = await uploadToImgBB(file);
      imageUrls.push(url);
    }
  } catch (err) {
    const { status, error } = uploadErrorResponse(err);
    return res.status(status).json({ error });
  }
  imageUrls.push(...parsedUrls.urls);

  const now = new Date();
  const doc = {
    title: String(title).trim(),
    description: String(description).trim(),
    categoryId: String(cat._id),
    categoryName: cat.name,
    condition,
    price: parsedPrice,
    location: String(location).trim(),
    images: imageUrls,
    sellerId: req.userId,
    sellerName: req.user.name || req.user.email || "Seller",
    status: "pending",
    isActive: true,
    views: 0,
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.collection("listings").insertOne(doc);
  res.status(201).json({ listing: { ...doc, _id: result.insertedId } });
}));

// Seller: list own listings
router.get("/mine", authenticateJWT, requireSeller, asyncHandler(async (req, res) => {
  const db = await getDb();
  const items = await db.collection("listings").find({ sellerId: req.userId }).sort({ createdAt: -1 }).toArray();
  res.json({ listings: items });
}));

// Seller: get own listing by ID
router.get("/mine/:id", authenticateJWT, requireSeller, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const item = await db.collection("listings").findOne({ _id: objectId, sellerId: req.userId });
  if (!item) return res.status(404).json({ error: "Listing not found" });
  res.json({ listing: item });
}));

// Seller: update own listing
router.patch("/mine/:id", authenticateJWT, requireSeller, imageUpload.array("images", 5), asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const item = await db.collection("listings").findOne({ _id: objectId });
  if (!item) return res.status(404).json({ error: "Listing not found" });
  if (String(item.sellerId) !== req.userId) return res.status(403).json({ error: "Not your listing" });

  const updates = { updatedAt: new Date() };
  if (typeof req.body.title === "string" && req.body.title.trim()) updates.title = req.body.title.trim();
  if (typeof req.body.description === "string" && req.body.description.trim()) updates.description = req.body.description.trim();
  if (req.body.condition && LISTING_CONDITIONS.has(req.body.condition)) updates.condition = req.body.condition;
  if (req.body.price !== undefined && Number(req.body.price) > 0) updates.price = Number(req.body.price);
  if (typeof req.body.location === "string" && req.body.location.trim()) updates.location = req.body.location.trim();
  // Seller self-promotion toggle (featured); admin feature toggle remains separate.
  if (typeof req.body.isFeatured === "boolean") updates.isFeatured = req.body.isFeatured;
  else if (typeof req.body.isFeatured === "string") updates.isFeatured = req.body.isFeatured === "true";
  if (req.body.categoryId) {
    const cat = await db.collection("categories").findOne({ name: String(req.body.categoryId).trim() });
    if (cat) { updates.categoryId = String(cat._id); updates.categoryName = cat.name; }
  }

  // Moderation on the resulting title+description when either is edited.
  if (updates.title !== undefined || updates.description !== undefined) {
    const mod = moderateText(`${updates.title ?? item.title ?? ""}\n${updates.description ?? item.description ?? ""}`);
    if (mod.action === "BLOCK") {
      return res.status(400).json({
        error: mod.message,
        moderation: { category: mod.category, action: mod.action },
      });
    }
  }

  // Handle new images (uploads and/or validated external URLs): append.
  const parsedUrls = parseImageUrls(req.body);
  if (parsedUrls.error) return res.status(400).json({ error: parsedUrls.error });
  const newCount = (req.files?.length || 0) + parsedUrls.urls.length;
  if (newCount > MAX_NEW_IMAGES) {
    return res.status(400).json({ error: `You can add up to ${MAX_NEW_IMAGES} images at a time` });
  }
  if ((item.images?.length || 0) + newCount > 10) {
    return res.status(400).json({ error: "A listing can have at most 10 images" });
  }
  if (newCount) {
    const newUrls = [];
    try {
      for (const file of (req.files || [])) {
        newUrls.push(await uploadToImgBB(file));
      }
    } catch (err) {
      const { status, error } = uploadErrorResponse(err);
      return res.status(status).json({ error });
    }
    newUrls.push(...parsedUrls.urls);
    updates.images = [...(item.images || []), ...newUrls];
  }

  // Material edits to an approved listing go back to pending for re-approval
  const importantFields = ["title", "description", "price", "condition", "categoryId", "location"];
  const changedImportant = importantFields.some((f) => updates[f] !== undefined);
  if (changedImportant && item.status === "approved") updates.status = "pending";

  await db.collection("listings").updateOne({ _id: objectId, sellerId: req.userId }, { $set: updates });
  res.json({ message: "Listing updated" });
}));

// Seller: delete own listing
router.delete("/mine/:id", authenticateJWT, requireSeller, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const item = await db.collection("listings").findOne({ _id: objectId });
  if (!item) return res.status(404).json({ error: "Listing not found" });
  if (String(item.sellerId) !== req.userId) return res.status(403).json({ error: "Not your listing" });
  await db.collection("listings").deleteOne({ _id: objectId });
  res.json({ message: "Listing deleted" });
}));

// Admin: list all listings with search/filter/sort
router.get("/admin/all", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const { page, limit, skip } = pagination(req.query);
  const query = {};
  if (req.query.status && req.query.status !== "all") query.status = String(req.query.status);
  if (req.query.search) {
    const rx = new RegExp(escapeRegex(req.query.search), "i");
    query.$or = [{ title: rx }, { description: rx }];
  }
  if (req.query.categoryId) query.categoryId = String(req.query.categoryId);
  if (req.query.sellerId) query.sellerId = String(req.query.sellerId);
  const total = await db.collection("listings").countDocuments(query);
  const items = await db.collection("listings").find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray();
  res.json({ listings: items, ...pageMeta(total, page, limit) });
}));

// Admin: approve/reject/feature listing
router.patch("/admin/:id", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const updates = { updatedAt: new Date() };
  if (req.body.status && LISTING_STATUSES.has(req.body.status)) updates.status = req.body.status;
  if (typeof req.body.isActive === "boolean") updates.isActive = req.body.isActive;
  if (typeof req.body.isFeatured === "boolean") updates.isFeatured = req.body.isFeatured;
  if (Object.keys(updates).length === 1) return res.status(400).json({ error: "Nothing to update" });
  const before = await db.collection("listings").findOne({ _id: objectId });
  const r = await db.collection("listings").updateOne({ _id: objectId }, { $set: updates });
  if (!r.matchedCount) return res.status(404).json({ error: "Listing not found" });
  // Return the authoritative post-update listing so the admin UI can render
  // the real backend status (e.g. hide Approve once status === "approved").
  const listing = await db.collection("listings").findOne({ _id: objectId });
  // Notify the seller on approve/reject transitions.
  if (before && updates.status && updates.status !== before.status &&
      (updates.status === "approved" || updates.status === "rejected")) {
    await notify(db, before.sellerId, "listing_status",
      `Listing ${updates.status}`,
      `Your listing "${before.title}" was ${updates.status} by the admin.`,
      "/dashboard/seller/listings");
  }
  res.json({ message: "Listing updated", listing });
}));

// Admin: delete a listing
router.delete("/admin/:id", authenticateJWT, requireAdmin, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const r = await db.collection("listings").deleteOne({ _id: objectId });
  if (!r.deletedCount) return res.status(404).json({ error: "Listing not found" });
  res.json({ message: "Listing deleted" });
}));

// ---- Buyer↔seller listing messages (polling-based; participants only) ----
router.post("/:id/messages", authenticateJWT, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const body = String(req.body?.body || "").trim().slice(0, 1000);
  if (!body) return res.status(400).json({ error: "Message is required" });
  const mod = moderateText(body);
  if (mod.action === "BLOCK") {
    return res.status(400).json({ error: mod.message, moderation: { category: mod.category, action: mod.action } });
  }
  const db = await getDb();
  const listing = await db.collection("listings").findOne({ _id: objectId });
  if (!listing) return res.status(404).json({ error: "Listing not found" });
  const isSeller = String(listing.sellerId) === req.userId;
  if (!isSeller && listing.status !== "approved") return res.status(404).json({ error: "Listing not found" });
  let buyerId = req.userId;
  if (isSeller) {
    buyerId = String(req.body?.buyerId || "").trim();
    if (!buyerId || buyerId === req.userId) return res.status(400).json({ error: "buyerId is required when replying as seller" });
    const buyer = await db.collection("user").findOne(userFilter(buyerId));
    if (!buyer) return res.status(400).json({ error: "Invalid buyerId" });
    buyerId = String(buyer._id);
  }
  const doc = {
    listingId: String(objectId), buyerId, sellerId: String(listing.sellerId),
    senderId: req.userId, senderRole: isSeller ? "seller" : "buyer",
    body, createdAt: new Date(),
  };
  const r = await db.collection("listingMessages").insertOne(doc);
  const otherId = isSeller ? buyerId : String(listing.sellerId);
  await notify(db, otherId, "listing_message", "New message about your listing",
    `You have a new message about "${listing.title}".`, `/listings/${objectId}`);
  res.status(201).json({ message: { ...doc, _id: r.insertedId } });
}));

router.get("/:id/messages", authenticateJWT, asyncHandler(async (req, res) => {
  const objectId = parseObjectId(req.params.id);
  if (!objectId) return res.status(400).json({ error: "Invalid ID" });
  const db = await getDb();
  const listing = await db.collection("listings").findOne({ _id: objectId });
  if (!listing) return res.status(404).json({ error: "Listing not found" });
  const isSeller = String(listing.sellerId) === req.userId;
  if (!isSeller && listing.status !== "approved") return res.status(404).json({ error: "Listing not found" });
  if (isSeller && !req.query.buyerId) {
    // Seller inbox summary: one latest message per buyer thread.
    const msgs = await db.collection("listingMessages")
      .find({ listingId: String(objectId) }).sort({ createdAt: -1 }).limit(200).toArray();
    const seen = new Map();
    for (const m of msgs) if (!seen.has(m.buyerId)) seen.set(m.buyerId, m);
    return res.json({ threads: [...seen.values()] });
  }
  const buyerId = isSeller ? String(req.query.buyerId) : req.userId;
  const messages = await db.collection("listingMessages")
    .find({ listingId: String(objectId), buyerId }).sort({ createdAt: 1 }).limit(200).toArray();
  res.json({ messages });
}));

export default router;
