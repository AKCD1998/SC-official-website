const { readSchemaName } = require("./config");

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quoteIdentifier(identifier, label) {
  if (!IDENTIFIER_PATTERN.test(identifier)) {
    const error = new Error(`Invalid PostgreSQL ${label}: ${identifier}`);
    error.statusCode = 500;
    throw error;
  }

  return `"${identifier}"`;
}

function getTables() {
  const schemaName = readSchemaName();
  const schemaSql = quoteIdentifier(schemaName, "schema");
  const qualifyTable = (tableName) => `${schemaSql}.${quoteIdentifier(tableName, "table")}`;

  return {
    accountingPrintBatches: qualifyTable("accounting_print_batches"),
    accountingPrintItems: qualifyTable("accounting_print_items"),
    accountingPrintNotifications: qualifyTable("accounting_print_notifications"),
    adaSmartShopeeJobEvents: qualifyTable("adasmart_shopee_job_events"),
    adaSmartShopeeJobs: qualifyTable("adasmart_shopee_jobs"),
    generatedFiles: qualifyTable("generated_files"),
    operationLogs: qualifyTable("operation_logs"),
    pharmcareDocuments: qualifyTable("pharmcare_documents"),
    pharmcareEmailAttachments: qualifyTable("pharmcare_email_attachments"),
    pharmcareEmailMessages: qualifyTable("pharmcare_email_messages"),
    previewSheets: qualifyTable("preview_sheets"),
    printJobs: qualifyTable("print_jobs"),
    processingBatches: qualifyTable("processing_batches"),
    processingRecordBranchCodes: qualifyTable("processing_record_branch_codes"),
    processingRecords: qualifyTable("processing_records"),
    schemaMigrations: qualifyTable("schema_migrations"),
    shopeeLegacyReconciliationDecisions: qualifyTable(
      "shopee_legacy_reconciliation_decisions",
    ),
    shopeeLegacyReconciliationApplyBatches: qualifyTable(
      "shopee_legacy_reconciliation_apply_batches",
    ),
    shopeeLegacyReconciliationApplyItems: qualifyTable(
      "shopee_legacy_reconciliation_apply_items",
    ),
    shopeeOrderEvents: qualifyTable("shopee_order_events"),
    shopeeFinancialVisibilitySettings: qualifyTable(
      "shopee_financial_visibility_settings",
    ),
    shopeeOrders: qualifyTable("shopee_orders"),
    shopeeLiveOrders: qualifyTable("shopee_live_orders"),
    shopeeOrderObservationBatches: qualifyTable("shopee_order_observation_batches"),
    shopeeOrderObservationEvents: qualifyTable("shopee_order_observation_events"),
    shopeeSalesSources: qualifyTable("shopee_sales_sources"),
    shopeeSalesOrderFacts: qualifyTable("shopee_sales_order_facts"),
    shopeePackingReferences: qualifyTable("shopee_packing_references"),
    shopeePackingChecks: qualifyTable("shopee_packing_checks"),
    shopeePackingIntradaySources: qualifyTable("shopee_packing_intraday_sources"),
    shopeePackingIntradayOrders: qualifyTable("shopee_packing_intraday_orders"),
    shopeeCopyBusinessDates: qualifyTable("shopee_copy_business_dates"),
    shopeeCopyLineEvidence: qualifyTable("shopee_copy_line_evidence"),
    shopeeCopyAllocationPolicies: qualifyTable("shopee_copy_allocation_policies"),
    shopeeSellerVoucherEvidence: qualifyTable("shopee_seller_voucher_evidence"),
    shopeeConfirmedSources: qualifyTable("shopee_confirmed_sources"),
    shopeeConfirmedDailyFacts: qualifyTable("shopee_confirmed_daily_facts"),
    shopeeSalesIngestJobs: qualifyTable("shopee_sales_ingest_jobs"),
    shopeeDocumentObservations: qualifyTable("shopee_document_observations"),
    shopeeOfficialDocumentSources: qualifyTable("shopee_official_document_sources"),
    shopeeProductInsightsFacts: qualifyTable("shopee_product_insights_facts"),
    shopeeCatalogGtinVersions: qualifyTable("shopee_catalog_gtin_versions"),
    shopeeCatalogGtinCaptures: qualifyTable("shopee_catalog_gtin_captures"),
    shopeeFinancialStatementFacts: qualifyTable("shopee_financial_statement_facts"),
    shopeeIncomeFacts: qualifyTable("shopee_income_facts"),
    shopeeSellerBalanceFacts: qualifyTable("shopee_seller_balance_facts"),
    shopeeReturnFacts: qualifyTable("shopee_return_facts"),
    pharmcareSyncRuns: qualifyTable("pharmcare_sync_runs"),
    pharmcareSyncState: qualifyTable("pharmcare_sync_state"),
    workbookUploads: qualifyTable("workbook_uploads"),
  };
}

module.exports = { getTables, quoteIdentifier };
