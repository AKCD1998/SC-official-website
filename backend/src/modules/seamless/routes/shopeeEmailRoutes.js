const express = require("express");
const multer = require("multer");
const {
  getAccountingCycleStatus,
} = require("../controllers/shopeeAccountingCycleController");
const {
  confirmDryRunQueue,
  createValidationPreview,
} = require("../controllers/adaSmartShopeeController");
const { listInbox } = require("../controllers/shopeeEmailController");
const {
  getDocumentFile,
  getDocumentJob,
  getDocumentSyncStatus,
} = require("../controllers/shopeeDocumentSyncStatusController");
const {
  applyLegacyReviews,
  getLegacyApplyPlan,
  listLegacyReviews,
  saveLegacyReview,
} = require("../controllers/shopeeLegacyReconciliationController");
const {
  exportSalesSummary,
  getAdaSmartCopySummary,
  getFinancialVisibility,
  getSalesReconciliation,
  getInboxOverview,
  getOrder,
  listOrders,
  listSalesSummary,
  syncOrders,
  updateFinancialVisibility,
} = require("../controllers/shopeeOrderController");
const { appAuth, shopeeDocumentsAuth } = require("../middleware/appAuth");
const { asyncHandler } = require("../utils/asyncHandler");
const {
  listPackingOrders, getPackingOrder, verifyPackingLabel, savePackingCheck, refreshPackingReferences, listPackingChecks,
  uploadPackingSnapshot, requirePackingAdmin,
} = require("../controllers/shopeePackingController");
const { PACKING_REPORT_MAX_BYTES } = require("../services/shopeePackingIntraday");

const router = express.Router();

router.get("/document-sync-status", shopeeDocumentsAuth, asyncHandler(getDocumentSyncStatus));
router.get("/document-sync-status/jobs/:jobId", shopeeDocumentsAuth, asyncHandler(getDocumentJob));
router.get("/document-sync-status/jobs/:jobId/file", shopeeDocumentsAuth, asyncHandler(getDocumentFile));
router.use(appAuth);
router.get("/packing/orders", asyncHandler(listPackingOrders));
router.get("/packing/checks", asyncHandler(listPackingChecks));
router.post("/packing/refresh", requirePackingAdmin, asyncHandler(refreshPackingReferences));
router.post("/packing/intraday", requirePackingAdmin, multer({
  limits: { fileSize: PACKING_REPORT_MAX_BYTES, files: 1, fields: 1, parts: 3, fieldSize: 50 },
}).single("file"), asyncHandler(uploadPackingSnapshot));
router.get("/packing/orders/:orderNumber", asyncHandler(getPackingOrder));
router.post("/packing/orders/:orderNumber/label", asyncHandler(verifyPackingLabel));
router.post("/packing/orders/:orderNumber/check", asyncHandler(savePackingCheck));
router.get("/accounting-cycle", asyncHandler(getAccountingCycleStatus));
router.post("/adasmart/validation-preview", asyncHandler(createValidationPreview));
router.post("/adasmart/confirm", asyncHandler(confirmDryRunQueue));
router.get("/inbox/overview", asyncHandler(getInboxOverview));
router.get("/inbox", asyncHandler(listInbox));
router.get("/orders", asyncHandler(listOrders));
router.get("/orders/financial-visibility", asyncHandler(getFinancialVisibility));
router.put("/orders/financial-visibility", asyncHandler(updateFinancialVisibility));
router.get("/orders/sales-summary", asyncHandler(listSalesSummary));
router.get("/orders/sales-summary/adasmart-copy", asyncHandler(getAdaSmartCopySummary));
router.get("/orders/sales-summary/export", asyncHandler(exportSalesSummary));
router.get("/orders/sales-reconciliation", asyncHandler(getSalesReconciliation));
router.get("/orders/legacy-reconciliation", asyncHandler(listLegacyReviews));
router.get(
  "/orders/legacy-reconciliation/apply-plan",
  asyncHandler(getLegacyApplyPlan),
);
router.post(
  "/orders/legacy-reconciliation/apply",
  asyncHandler(applyLegacyReviews),
);
router.post(
  "/orders/legacy-reconciliation/:orderNumber",
  asyncHandler(saveLegacyReview),
);
router.get("/orders/:orderNumber", asyncHandler(getOrder));
router.post("/orders/sync", asyncHandler(syncOrders));

module.exports = router;
