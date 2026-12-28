import { Router } from "express";
import { authenticateJWT } from "../lib/auth.js";
import { asyncHandler } from "../lib/helpers.js";
import { imageUpload, uploadErrorResponse, uploadToImgBB } from "../lib/imgbb.js";
const router = Router();
router.post("/image", authenticateJWT, imageUpload.single("image"), asyncHandler(async (req, res) => {
  try {
    const url = await uploadToImgBB(req.file);
    res.json({ url });
  } catch (err) {
    const { status, error } = uploadErrorResponse(err);
    res.status(status).json({ error });
  }
}));
export default router;
