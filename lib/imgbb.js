import multer from "multer";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export const imageUpload = multer({
  storage: multer.memoryStorage(),
  // Listing routes accept up to 5 files via array("images", 5); the global
  // files limit must not undercut that (was 1, breaking multi-upload).
  limits: { fileSize: MAX_IMAGE_BYTES, files: 5 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME_TYPES.has(file.mimetype)) return cb(null, true);
    const err = new Error("Only JPEG, PNG, WebP or GIF images are allowed");
    err.status = 400;
    return cb(err);
  },
});

export async function uploadToImgBB(file) {
  if (!file?.buffer) {
    const err = new Error("Image file is required");
    err.status = 400;
    throw err;
  }
  if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
    const err = new Error("Unsupported image format");
    err.status = 400;
    throw err;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    const err = new Error("Image exceeds the 5MB limit");
    err.status = 400;
    throw err;
  }
  const apiKey = process.env.IMGBB_API_KEY;
  if (!apiKey) {
    const err = new Error("Image upload is not configured");
    err.status = 500;
    throw err;
  }
  const formData = new FormData();
  formData.append("image", file.buffer.toString("base64"));
  const response = await fetch(`https://api.imgbb.com/1/upload?key=${apiKey}`, {
    method: "POST",
    body: formData,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success || !data?.data?.url) {
    const err = new Error("Failed to upload image to ImgBB");
    err.status = 502;
    throw err;
  }
  return data.data.url;
}

// Map uploadToImgBB failures to a clear, user-friendly HTTP response.
// The global error handler masks all >=500 messages as "Internal server
// error", which would hide a missing/forbidden ImgBB key from the user.
// Messages here never include the key or provider internals.
export function uploadErrorResponse(err) {
  if (err?.status === 500) {
    return {
      status: 503,
      error: "Image upload is not configured on the server. Please use the Image URL option instead.",
    };
  }
  if (err?.status === 400) {
    return { status: 400, error: err.message || "Invalid image file" };
  }
  return {
    status: 502,
    error: "Image upload failed. Please try again or use the Image URL option.",
  };
}
