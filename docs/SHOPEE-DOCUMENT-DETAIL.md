# Shopee document links

Seamless opens one import or observation at `/shopee/document-sync-status?job=<jobId>` and keeps the URL through login. Use the existing admin session. The same link is available from the grid and future successful agent notifications. Empty e-Tax results show the observation and its timestamp.

The API first checks for an accounting original with the same shop, report type, and SHA-256. Other originals are read from the completed job's existing agent archive. The web requests the file on demand, checks the SHA-256 again, and sends a `no-store` response. The API keeps the existing ingest and observation tables. Printing opens the browser's print dialog. Excel previews display at most 200 rows and 35 columns per sheet. Download the original for the complete workbook and its formatting.

## Agent archive connection

Run `node src/document-archive.mjs` under a service account with read access to the configured agent data directories. It listens on `127.0.0.1` using `SHOPEE_ARCHIVE_PORT` or port `8784`. Set the relevant shop's `SHOPEE_ARCHIVE_SC_DATA_DIR` or `SHOPEE_ARCHIVE_DR_DATA_DIR` and matching `SHOPEE_ARCHIVE_SC_TOKEN` or `SHOPEE_ARCHIVE_DR_TOKEN` on each host. Use a separate secret of at least 32 characters per shop. Route HTTPS `GET` and `HEAD` for the archive's `/documents` endpoint through the existing private ingress or HTTPS reverse proxy. Keep its loopback listener private.

Set `SEAMLESS_SHOPEE_ARCHIVE_SC_URL` and `SEAMLESS_SHOPEE_ARCHIVE_SC_TOKEN` on the API for SC Drug Store, and `SEAMLESS_SHOPEE_ARCHIVE_DR_URL` and `SEAMLESS_SHOPEE_ARCHIVE_DR_TOKEN` for DR.Morepen. Each URL is the HTTPS base for the archive on the host retaining that shop's files, before `/documents`. A shop without archive settings can still display import and observation records and accounting originals already stored on the web. Archived reports remain available for as long as the completed manifest and original file remain on the agent.

Release the API and Seamless frontend before changing the agent notification payload. Check one retained PDF or e-Tax ZIP and one verified no-file job with the existing admin login, then check that a regular session gets HTTP 403 on both detail and download. Update `src/core.mjs` on the active notification workers once those web URLs resolve. A later normal ingest generates the new Discord link.
