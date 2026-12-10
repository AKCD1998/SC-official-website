const { getTables } = require("../tables");
const { conflict } = require("../errors");

async function importCatalogGtinSources([source], { client, actor }) {
  const { shopeeCatalogGtinCaptures: sources, shopeeCatalogGtinVersions: versions } = getTables();
  const { shopCode, startDate, sourceSha256, sourceFilename, observedAt, control, facts } = source;
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`shopee-catalog-gtin:${shopCode}`]);
  const { rows: [latest] } = await client.query(`
    SELECT to_char(capture_date, 'YYYY-MM-DD') AS day, source_sha256, control
    FROM ${sources} WHERE shop_code = $1
    ORDER BY capture_date DESC LIMIT 1
  `, [shopCode]);
  if (latest?.day === startDate && latest.source_sha256 === sourceSha256) return { imported: 0, unchanged: 1 };
  if (latest && (latest.day >= startDate || latest.control.sellerExportId !== control.sellerExportId)) {
    throw conflict("Catalog capture is older than the latest evidence or conflicts with the accepted daily shop capture.");
  }
  await client.query(`
    INSERT INTO ${sources} (shop_code, source_sha256, source_filename, observed_at,
      capture_date, source_row_count, control, imported_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  `, [shopCode, sourceSha256, sourceFilename, observedAt, startDate, facts.length, control, actor]);
  const { rows: [delta] } = await client.query(`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset($4::jsonb) AS i(listing_id text, variation_id text,
        title text, variation_name text, seller_sku text, gtin text, source_row int)
    ), current_versions AS (
      SELECT * FROM ${versions} WHERE shop_code = $1 AND valid_until IS NULL
    ), delta AS (
      SELECT i.*, v.listing_id IS NOT NULL AS previous
      FROM incoming i LEFT JOIN current_versions v USING(listing_id, variation_id)
      WHERE v.listing_id IS NULL OR
        ROW(i.title, i.variation_name, i.seller_sku, i.gtin) IS DISTINCT FROM
        ROW(v.title, v.variation_name, v.seller_sku, v.gtin)
    ), removed AS (
      SELECT listing_id, variation_id FROM current_versions
      EXCEPT SELECT listing_id, variation_id FROM incoming
    ), closed AS (
      UPDATE ${versions} v SET valid_until = $2
      WHERE v.shop_code = $1 AND v.valid_until IS NULL AND (
        EXISTS (SELECT 1 FROM delta d WHERE (d.listing_id, d.variation_id) = (v.listing_id, v.variation_id))
        OR EXISTS (SELECT 1 FROM removed r WHERE (r.listing_id, r.variation_id) = (v.listing_id, v.variation_id)))
      RETURNING v.listing_id, v.variation_id
    ), inserted AS (
      INSERT INTO ${versions} (shop_code, listing_id, variation_id, title, variation_name, seller_sku,
        gtin, valid_from, source_sha256, source_row)
      SELECT $1, d.listing_id, d.variation_id, d.title, d.variation_name, d.seller_sku, d.gtin, $2, $3, d.source_row
      FROM delta d LEFT JOIN closed c USING(listing_id, variation_id)
      WHERE NOT d.previous OR c.listing_id IS NOT NULL
      RETURNING 1
    )
    SELECT (SELECT count(*)::int FROM inserted) AS upserts,
      (SELECT count(*)::int FROM removed) AS removals
  `, [shopCode, startDate, sourceSha256, JSON.stringify(facts)]);
  await client.query(`UPDATE ${sources}
    SET control = control || $3::jsonb WHERE shop_code = $1 AND capture_date = $2`,
  [shopCode, startDate, JSON.stringify(delta)]);
  return { imported: 1, unchanged: 0 };
}

module.exports = { importCatalogGtinSources };
