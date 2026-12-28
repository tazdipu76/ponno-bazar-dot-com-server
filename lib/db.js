import { MongoClient } from "mongodb";

// Single MongoClient for the whole Express process.
// Root-cause notes for the historical MongoTopologyClosedError:
//  - The previous code connected lazily inside a per-request middleware with a
//    plain boolean guard, so concurrent first requests raced `client.connect()`.
//  - No code path called client.close() per request (verified by grep), so the
//    fix here is structural: one client, one cached connect promise, cleared
//    ONLY on failure (so a rejected promise is never cached forever), and the
//    client is closed only during graceful shutdown in index.js.
const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) throw new Error("MONGODB_URI is not defined");

// Actual Atlas database holding the preserved Better Auth records
// (collections: user, session, account, jwks). Do not point this at a new DB.
const DB_NAME =
  process.env.MONGODB_DATABASE || process.env.DB_NAME || "wedding-planner";

const client = new MongoClient(uri, {
  maxPoolSize: 20,
  minPoolSize: 1,
  serverSelectionTimeoutMS: 10000,
});
let db = null;
let connectPromise = null;

export function getDb() {
  if (!connectPromise) {
    connectPromise = client
      .connect()
      .then(() => {
        db = client.db(DB_NAME);
        return db;
      })
      .catch((err) => {
        connectPromise = null; // never cache a permanently rejected promise
        throw err;
      });
  }
  return connectPromise;
}

export async function closeDb() {
  connectPromise = null;
  db = null;
  await client.close().catch(() => {});
}

export async function ensureIndexes(database) {
  // allSettled: an equivalent index under a different name/options in a
  // shared DB (e.g. ponno-bazar text index incl. location) must not abort
  // the remaining index creation or crash startup.
  const results = await Promise.allSettled([
    // Listings (replaces menuItems)
    database.collection("listings").createIndexes([
      { key: { status: 1, isActive: 1, createdAt: -1 } },
      { key: { sellerId: 1, createdAt: -1 } },
      { key: { categoryId: 1 } },
      { key: { location: 1 } },
      { key: { price: 1 } },
      { key: { title: "text", description: "text" } },
    ]),
    // Orders (buyer/seller)
    database.collection("orders").createIndexes([
      { key: { buyerId: 1, createdAt: -1 } },
      { key: { sellerId: 1, createdAt: -1 } },
      { key: { listingId: 1 } },
      { key: { status: 1 } },
      { key: { paymentStatus: 1 } },
    ]),
    // Payments (replaces transactions)
    database.collection("payments").createIndexes([
      { key: { orderId: 1 } },
      { key: { stripeSessionId: 1 }, unique: true, sparse: true },
    ]),
    // Reviews (one per order)
    database.collection("reviews").createIndex(
      { orderId: 1, reviewerId: 1 },
      { unique: true },
    ),
    database.collection("reviews").createIndex({ listingId: 1 }),
    // Seller applications: history is preserved (rejected rows stay), so only
    // one PENDING application per user is enforced — reapply after rejection inserts a new row.
    database.collection("sellerApplications").createIndex({ userId: 1 }),
    database.collection("sellerApplications").createIndex({ status: 1 }),
    database.collection("sellerApplications").createIndex(
      { userId: 1, status: 1 },
      { unique: true, partialFilterExpression: { status: "pending" } },
    ),
    // Users
    database.collection("user").createIndex({ role: 1 }),
    // AI chat conversations (per-user history; embedded ordered messages)
    database.collection("chatConversations").createIndex({ userId: 1, updatedAt: -1 }),
    // Security events from AI chat (safe metadata only)
    database.collection("securityEvents").createIndex({ category: 1, createdAt: -1 }),
    // Buyer↔seller listing messages
    database.collection("listingMessages").createIndex({ listingId: 1, buyerId: 1, createdAt: 1 }),
    // NOTE: email uniqueness is owned by Better Auth (user_email_uidx) - do not redeclare it here.
    // Categories
    database.collection("categories").createIndex({ isActive: 1 }),
    database.collection("categories").createIndex({ name: 1 }, { unique: true }),
  ]);
  for (const r of results) {
    if (r.status === "rejected") console.error("ensureIndexes warning:", r.reason?.message);
  }
}

export { client as mongoClient, DB_NAME };
