const express = require("express");
const { shopeeDocumentsAuth } = require("../middleware/appAuth");
const { badRequest } = require("../errors");
const { asyncHandler } = require("../utils/asyncHandler");
const { listCases, findCaseIdsByCustomerName, detail, createCase, updateCaseDetails, appendEvent,
  getClaimOrderProducts, getCaseOrderEvidence, previewCaseReview, getEventReview } = require("../services/shopeeClaims");
const { claimReviewWorkbook } = require("../services/shopeeClaimManagement");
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
router.post("/customer-name-search", asyncHandler(async (req, res) => {
  res.json({ caseIds: await findCaseIdsByCustomerName(req.body.query) });
}));
router.get("/products", asyncHandler(async (req, res) => res.json({ products: await searchClaimProducts(req.query.q) })));
router.get("/order-products", asyncHandler(async (req, res) => {
  res.json(await getClaimOrderProducts(req.query.orderRef));
}));
router.get("/:id/order-evidence", asyncHandler(async (req, res) => {
  res.json(await getCaseOrderEvidence(req.params.id, req.query.orderRef));
}));
router.post("/:id/review-preview", asyncHandler(async (req, res) => {
  res.json(await previewCaseReview(req.params.id, req.body));
}));
router.get("/:id/events/:eventId/review.xlsx", asyncHandler(async (req, res) => {
  const review = await getEventReview(req.params.id, req.params.eventId);
  const workbook = await claimReviewWorkbook(review);
  res.attachment(`${req.params.id}-review-${req.params.eventId}.xlsx`).send(workbook);
}));
router.get("/:id", asyncHandler(async (req, res) => res.json(await detail(req.params.id))));
router.post("/", asyncHandler(async (req, res) => res.status(201).json(await createCase(req.body, req.appActor))));
router.patch("/:id", asyncHandler(async (req, res) => res.json(await updateCaseDetails(req.params.id, req.body))));
router.post("/:id/events", asyncHandler(async (req, res) => {
  res.status(201).json(await appendEvent(req.params.id, req.body, req.appActor));
}));

module.exports = router;
