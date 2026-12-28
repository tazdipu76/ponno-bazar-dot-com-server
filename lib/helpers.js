import { ObjectId } from "mongodb";

export const MARKETPLACE_CATEGORIES = [
  "Electronics",
  "Furniture",
  "Vehicles",
  "Books",
  "Fashion",
  "Home Appliances",
];

export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Better Auth stores user _id as ObjectId; JWT sub / API ids are strings.
// Match both forms so updates never silently miss.
export function userFilter(id) {
  const s = String(id);
  return ObjectId.isValid(s) ? { $or: [{ _id: new ObjectId(s) }, { _id: s }] } : { _id: s };
}

export function parseObjectId(value) {
  if (!value || !ObjectId.isValid(String(value))) return null;
  return new ObjectId(String(value));
}

export function pagination(query, maxLimit = 50) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || 12));
  return { page, limit, skip: (page - 1) * limit };
}

export function pageMeta(total, page, limit) {
  return { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
}

// Role/subscription defaults for accounts created before additionalFields existed.
export function normalizeUser(user) {
  if (!user) return null;
  const { password, ...safe } = user;
  // Legacy PizzaHub roles mapped for existing accounts: customer->user, vendor->seller
  const legacyRole = safe.role === "customer" ? "user" : safe.role === "vendor" ? "seller" : safe.role;
  return {
    ...safe,
    role: legacyRole || "user",
    sellerStatus: safe.sellerStatus || null,
    businessName: safe.businessName || null,
    businessDescription: safe.businessDescription || null,
    phone: safe.phone || null,
    address: safe.address || null,
    isBanned: Boolean(safe.isBanned),
    wishlist: Array.isArray(safe.wishlist) ? safe.wishlist : [],
    favorites: Array.isArray(safe.favorites) ? safe.favorites : [],
    subscriptionPlan: safe.subscriptionPlan || "free",
    lifetimePremium: Boolean(safe.lifetimePremium),
    premiumPurchasedAt: safe.premiumPurchasedAt || null,
    isBlocked: Boolean(safe.isBlocked),
  };
}

export function isPremiumActive(user) {
  if (!user) return false;
  // Lifetime Premium (one-time payment) never expires and is never downgraded.
  if (user.lifetimePremium || user.premiumPurchasedAt) return true;
  if (user.subscriptionPlan !== "premium") return false;
  // Legacy recurring grants (pre-lifetime model) keep their expiry semantics
  // until they lapse; they are never deleted or downgraded by this refactor.
  const exp = user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt) : null;
  return !exp || exp.getTime() > Date.now();
}

export function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function sellerInfo(db, sellerId) {
  if (!sellerId) return null;
  const u = await db.collection("user").findOne(userFilter(sellerId));
  if (!u) return null;
  return { id: String(u._id), name: u.name || "", businessName: u.businessName || null, businessDescription: u.businessDescription || null, image: u.image || null, sellerStatus: u.sellerStatus || null };
}

let mailTransporterPromise = null;
async function getMailer() {
  if (!process.env.SMTP_HOST) return null;
  if (!mailTransporterPromise) {
    mailTransporterPromise = import("nodemailer").then(({ default: nodemailer }) =>
      nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === "true",
        auth: process.env.SMTP_USER
          ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || "" }
          : undefined,
      }),
    );
  }
  return mailTransporterPromise;
}

export async function notify(db, userId, type, title, message, link) {
  if (!userId) return;
  await db.collection("notifications").insertOne({ userId: String(userId), type, title, message: message || "", link: link || null, isRead: false, createdAt: new Date() }).catch(() => {});
  // Optional email delivery when SMTP is configured (env-gated; in-app
  // notification above always happens). Fire-and-forget: failures never
  // break the triggering operation, and no credentials are ever logged.
  try {
    const transporter = await getMailer();
    if (!transporter) return;
    const user = await db.collection("user").findOne(userFilter(userId));
    if (!user?.email) return;
    await transporter.sendMail({
      from: process.env.SMTP_FROM || "Ponno-Bazar.com <no-reply@ponno-bazar.local>",
      to: user.email,
      subject: title,
      text: `${message || ""}\n\n${link ? `https://ponno-bazar.com${link}` : ""}`.trim(),
    });
  } catch { /* email is best-effort */ }
}
