const express = require("express");
const { shopeeDocumentsAuth } = require("../middleware/appAuth");
const { badRequest } = require("../errors");
const { asyncHandler } = require("../utils/asyncHandler");
const { listCases, detail, createCase, updateCaseDetails, appendEvent } = require("../services/shopeeClaims");
const { searchClaimProducts } = require("../services/shopeeClaimCatalog");

const router = express.Router();
router.use(shopeeDocumentsAuth, (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  if ((req.method === "POST" || req.method === "PATCH") &&
      (!req.is("application/json") || !req.body || Array.isArray(req.body))) {
    return next(badRequest("กรุณาส่งข้อมูลแบบ JSON"));
  }
  return next();
});
router.get("/", asyncHandler(async (_req, res) => res.json({ cases: await listCases() })));
router.get("/products", asyncHandler(async (req, res) => res.json({ products: await searchClaimProducts(req.query.q) })));
router.get("/:id", asyncHandler(async (req, res) => res.json(await detail(req.params.id))));
router.post("/", asyncHandler(async (req, res) => res.status(201).json(await createCase(req.body, req.appActor))));
router.patch("/:id", asyncHandler(async (req, res) => res.json(await updateCaseDetails(req.params.id, req.body))));
router.post("/:id/events", asyncHandler(async (req, res) => {
  res.status(201).json(await appendEvent(req.params.id, req.body, req.appActor));
}));

module.exports = router;
