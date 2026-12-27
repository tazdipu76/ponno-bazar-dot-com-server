import { Router } from "express";
import { getDb } from "../lib/db.js";
import { asyncHandler, escapeRegex } from "../lib/helpers.js";

const router = Router();
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";

router.post("/chat", asyncHandler(async (req, res) => {
  const message = String(req.body?.message || req.body?.prompt || "").trim().slice(0, 1000);
  if (!message) return res.status(400).json({ error: "Message is required" });
  const db = await getDb();

  // Extract constraints heuristically, then search REAL listings only.
  const priceMatch = message.match(/under|below|max|budget[:\s]*([\d,]+)/i);
  let maxPrice = null;
  const numMatch = message.match(/([\d,]{3,})/);
  if (/under|below|budget/i.test(message) && numMatch) maxPrice = Number(numMatch[1].replace(/,/g, ""));

  // Keywords: strip stopwords, search title/description
  const words = message.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !["need", "want", "looking", "please", "under", "bdt", "taka", "price", "the", "for", "and", "used"].includes(w));
  const query = { status: "approved", isActive: { $ne: false } };
  if (words.length) query.$or = [{ title: { $regex: escapeRegex(words[0]), $options: "i" } }, { description: { $regex: escapeRegex(words.join("|")), $options: "i" } }];
  if (/dhaka|chattogram|sylhet|khulna|rajshahi/i.test(message)) query.location = { $regex: escapeRegex(message.match(/dhaka|chattogram|sylhet|khulna|rajshahi/i)[0]), $options: "i" };
  if (maxPrice) query.price = { $lte: maxPrice };
  if (/used/i.test(message)) query.condition = "used";

  let listings = [];
  try { listings = await db.collection("listings").find(query).sort({ views: -1 }).limit(8).toArray(); } catch { listings = []; }

  const safe = listings.map((l) => ({ id: String(l._id), title: l.title, price: l.price, currency: "BDT", condition: l.condition, location: l.location, category: l.categoryName || l.categoryId }));

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.json({ reply: listings.length ? `I found ${listings.length} matching listing(s) on Ponno-Bazar.com. Check the recommendations below for real prices and availability.` : "No matching approved listings found right now. Try browsing categories or tell me a budget/location.", recommendations: safe });
  }
  try {
    const prompt = `You are Ponno-Bazar Assistant, a marketplace shopping assistant for Bangladesh site Ponno-Bazar.com. Only recommend products from this JSON (real listings). Never invent products or prices. If none match, say so. User: "${message}"\nListings: ${JSON.stringify(safe)}\nAnswer briefly in helpful tone, mention prices in BDT and condition. Do not claim unavailable items are available.`;
    const r = await fetch(`${GEMINI_URL}?key=${apiKey}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }) });
    const data = await r.json().catch(() => null);
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    if (!r.ok || !text) throw new Error("Gemini unavailable");
    res.json({ reply: text, recommendations: safe });
  } catch {
    res.json({ reply: listings.length ? `Here are real matching listings from Ponno-Bazar.com (prices in BDT).` : "I couldn't reach the AI assistant, and no matching approved listings were found. Please browse listings directly.", recommendations: safe });
  }
}));

export default router;
