import "dotenv/config";
import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
const dbName = process.env.MONGODB_DATABASE || process.env.DB_NAME || "wedding-planner";
if (!uri) throw new Error("MONGODB_URI is not defined");

const CATEGORIES = [
  ["Electronics", "Phones, laptops, TVs and gadgets"],
  ["Furniture", "Beds, tables, sofas and home furniture"],
  ["Vehicles", "Cars, bikes and spare parts"],
  ["Books", "Novels, textbooks and comics"],
  ["Fashion", "Clothing, shoes and accessories"],
  ["Home Appliances", "Fridges, washers, fans and kitchen appliances"],
];

const client = new MongoClient(uri);
await client.connect();
const db = client.db(dbName);
for (const [name, description] of CATEGORIES) {
  const existing = await db.collection("categories").findOne({ name });
  if (!existing) {
    await db.collection("categories").insertOne({ name, description, image: null, isActive: true, createdAt: new Date(), updatedAt: new Date() });
    console.log("created", name);
  } else console.log("exists", name);
}
await client.close();
