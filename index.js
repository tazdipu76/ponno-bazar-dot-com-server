import "dotenv/config";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import { closeDb, ensureIndexes, getDb } from "./lib/db.js";
import aiRouter from "./routes/ai.js";
import categoriesRouter from "./routes/categories.js";
import listingsRouter from "./routes/listings.js";
import { adminRouter, analyticsRouter, notificationsRouter, reviewsRouter, wishlistRouter } from "./routes/marketplace.js";
import { ordersRouter, sellerRouter } from "./routes/orders.js";
import paymentsRouter from "./routes/payments.js";
import sellerApplicationsRouter from "./routes/sellerApplications.js";
import uploadsRouter from "./routes/uploads.js";
import usersRouter from "./routes/users.js";

const app = express();
const port = process.env.PORT || 8000;
const allowedOrigins = [process.env.FRONTEND_URL, process.env.CLIENT_URL, "http://localhost:3000"].filter(Boolean);

app.use(cors({
  origin(origin, cb) {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error("Origin not allowed by CORS"));
  },
  credentials: true,
  allowedHeaders: ["Content-Type", "Authorization"],
}));

// No Stripe webhooks for Ponno-Bazar.com — verification is via POST /api/payments/verify only.
app.use(express.json({ limit: "1mb" }));
// Tiered rate limiting (was: one global 300/15min bucket for every /api call).
// A single shared bucket let read-heavy dashboard browsing (plus per-keystroke
// search and a client render loop) exhaust the allowance and 429 even
// authentication itself. Tiers keep protection where it matters while
// legitimate read traffic gets a generous allowance:
const rateLimitMessage = { error: "Too many requests. Please wait a moment and try again." };
const readLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 1500, standardHeaders: true, legacyHeaders: false, message: rateLimitMessage });
const writeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false, message: rateLimitMessage });
// Sensitive writes (auth-adjacent, payments, AI, uploads): tighter ceiling.
const sensitiveLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: rateLimitMessage });
// NOTE: inside app.use("/api", ...) req.path has the mount prefix stripped.
const SENSITIVE_RE = /^\/(ai|payments|orders|uploads)\b/;
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && SENSITIVE_RE.test(req.path)) return sensitiveLimiter(req, res, next);
  return (req.method === "GET" ? readLimiter : writeLimiter)(req, res, next);
});

app.get("/", (_req, res) => res.json({ status: "ok", service: "Ponno-Bazar.com API", health: "/health" }));
app.get("/health", async (_req, res) => {
  try { const db = await getDb(); await db.command({ ping: 1 }); res.json({ status: "ok" }); }
  catch { res.status(500).json({ status: "error" }); }
});

app.use("/api/categories", categoriesRouter);
app.use("/api/listings", listingsRouter);
app.use("/api/users", usersRouter);
app.use("/api/profile", usersRouter);
app.use("/api/seller-applications", sellerApplicationsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/seller", sellerRouter); // GET /api/seller/sales, /purchases
app.use("/api/payments", paymentsRouter);
app.use("/api/reviews", reviewsRouter);
app.use("/api/wishlist", wishlistRouter);
app.use("/api/favorites", wishlistRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/analytics", analyticsRouter);
app.use("/api/admin", adminRouter);
app.use("/api/ai", aiRouter);
app.use("/api/uploads", uploadsRouter);
app.use("/api", uploadsRouter);

app.use((req, res) => res.status(404).json({ error: "Route not found" }));
app.use((err, _req, res, _next) => {
  const isStripeError = typeof err.type === "string" && err.type.startsWith("Stripe");
  const status = err.status || (err.name === "MulterError" ? 400 : 500);
  if (status >= 500) {
    // Log type/code/message only — never keys, tokens, or stack traces to clients.
    console.error(isStripeError ? `Stripe error (${err.type}/${err.code || "-"}): ${err.message}` : err.message);
  }
  res.status(status).json({ error: status >= 500 ? "Internal server error" : err.message });
});

const server = app.listen(port, async () => {
  console.log(`Ponno-Bazar.com Express server running on port ${port}`);
  try { const db = await getDb(); await ensureIndexes(db); console.log("MongoDB connected; indexes ensured"); }
  catch (err) { console.error("MongoDB startup connection failed:", err.message); }
});
async function shutdown(signal) {
  console.log(`Received ${signal}, closing server and MongoDB connection...`);
  server.close(async () => { await closeDb(); process.exit(0); });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
export default app;
