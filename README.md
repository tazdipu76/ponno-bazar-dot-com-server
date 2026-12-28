# Ponno-Bazar.com — Server

Express 5 API for Ponno-Bazar.com (transformed from PizzaHub, reusing JWT/JWKS auth, MongoDB singleton, ImgBB, and Stripe Checkout patterns — without webhooks).

## API
| Area | Endpoints |
|---|---|
| Health | `GET /`, `GET /health` |
| Categories | `GET /api/categories[/:id]` (public), `POST/PATCH/DELETE /api/categories` (admin) |
| Listings | `GET /api/listings` (search, categoryId, condition, location, min/maxPrice, sort=`newest\|price_asc\|price_desc\|views_desc`, pagination), `GET /api/listings/:id` (+view), `POST /api/listings` (approved seller, multipart images, status=pending), `GET/PATCH/DELETE /api/listings/mine[/:id]`, admin `GET /api/listings/admin/all`, `PATCH/DELETE /api/listings/admin/:id` |
| Users/Profile | `GET/PATCH /api/users/me`, `POST/GET /api/users/seller-application`, admin `GET /api/users/admin/list`, `GET /api/users/admin/:id`, `PATCH /api/users/admin/:id/block`, `PATCH /api/users/admin/:id/role` |
| Seller applications | `GET /api/seller-applications/admin`, `PATCH /api/seller-applications/admin/:id` (approve/reject → user sellerStatus), `GET /api/seller-applications/mine` |
| Orders | Buyer `POST /api/orders` (Stripe Checkout, DB price), `GET /api/orders/my`, `GET /api/orders/my/:id`, `PATCH /api/orders/my/:id/deliver`; Seller `GET /api/seller/sales`, `PATCH /api/seller/sales/:id/ship`, `GET /api/seller/purchases` |
| Payments (no webhooks) | `POST /api/payments/verify`, `GET /api/payments/status/:orderId` |
| Reviews | `GET /api/reviews/listing/:listingId`, `GET /api/reviews/my`, `POST /api/reviews` (delivered only, 1–5, one per order) |
| Wishlist | `GET /api/wishlist`, `POST /api/wishlist/:listingId`, `GET/POST /api/favorites[/:id]` |
| Notifications | `GET /api/notifications`, `PATCH /api/notifications/:id/read`, `PATCH /api/notifications/read-all` |
| Analytics | `GET /api/analytics/admin\|seller\|user` (MongoDB aggregation) |
| Admin | `GET /api/admin/orders[/:id]`, `PATCH /api/admin/orders/:id/refund`, `GET /api/admin/transactions`, `GET/DELETE /api/admin/reviews[/:id]`, `GET /api/admin/sellers`, `PATCH /api/admin/sellers/:id/suspend` |
| AI | `POST /api/ai/chat` (Gemini grounded on real listings; fallback without key) |
| Uploads | `POST /api/uploads/image` (authenticated ImgBB) |

## Auth
`lib/auth.js`: verifies Better Auth JWTs via JWKS with `jose` (EdDSA default), loads user from MongoDB, rejects blocked/banned. Guards: `requireUser` (user+seller), `requireSeller`, `requireApprovedSeller`, `requireAdmin`. Legacy `customer`/`vendor` roles are mapped to `user`/`seller` in `normalizeUser`.

## Payments (no webhooks)
Checkout: backend reads listing price from MongoDB, creates pending order + payment record, creates Stripe session (metadata orderId/listingId/buyerId/sellerId/amount/currency, `client_reference_id`=orderId, customer email from JWT user). Verify: `POST /api/payments/verify` re-retrieves the session, checks paid status, amount in cents vs order, currency, and buyer ownership; updates pending payment → paid idempotently (unique `stripeSessionId`), order → `confirmed`/`paid`. No webhook routes or secrets.

## Live Site
- Server: TBD (Vercel) — set CORS origins + `AUTH_JWKS_URL` to the deployed client in production.

## Test Credentials
Create accounts via the client `/signup` page:
| Role | How to obtain |
|------|---------------|
| Admin | Create account → promote to `admin` in MongoDB `user` collection, or via Admin → Users → Promote (only admins can access `/dashboard/admin`) |
| User (Buyer) | Create account selecting "Buy" — active immediately |
| Seller | Create account selecting "Sell" (status `pending`) → Admin approves at `/dashboard/admin/sellers` → status `approved` |

## Live Site
- Server: https://ponno-bazar-dot-com-server.vercel.app
- Health check: https://ponno-bazar-dot-com-server.vercel.app/health

## Test Credentials
Create accounts via the client `/signup` page:
| Role | How to obtain |
|------|---------------|
| Admin | Create account → promote to `admin` in MongoDB `user` collection |
| User (Buyer) | Create account selecting "Buy" — active immediately |
| Seller | Create account selecting "Sell" (status `pending`) → Admin approves |

## Setup
```bash
cp .env.example .env   # PORT, MONGODB_URI, MONGODB_DATABASE, CLIENT_URL/FRONTEND_URL, AUTH_JWKS_URL, STRIPE_SECRET_KEY, IMGBB_API_KEY, optional GEMINI_API_KEY
npm install
npm run dev            # or npm start (PORT default 8000)
node scripts/seed-categories.mjs   # seed Electronics/Furniture/Vehicles/Books/Fashion/Home Appliances
```
Health check: `GET /health`. Set CORS origins + JWKS URL to the deployed client in production.
