import { Router } from "express";
import { authenticateJWT } from "../lib/auth.js";
import { asyncHandler } from "../lib/helpers.js";
import { imageUpload, uploadToImgBB } from "../lib/imgbb.js";
const router = Router();
router.post("/image", authenticateJWT, imageUpload.single("image"), asyncHandler(async (req, res) => {
  const url = await uploadToImgBB(req.file);
  res.json({ url });
}));
export default router;
