# SC Drug Store follow-up on 15 accounting copy contracts

The prior December 9 audit found 15 historical contracts whose own entries had no reusable approval. Checking them against the rest of the canonical registry resolves eight through already approved continuations. This release adds five reusable exact options, four confirmed Mybacin titles on those continuations, and evidenced dates for the two options whose older and newer records differ.

## Reviewed paths

| Original contract suffix | Selected option | POS SKU and base quantity | Current rule |
| --- | --- | --- | --- |
| 03 | Mybacin blackcurrant 20 sachets | `IC-004321` ×20 ซอง | `sc-copy-review-20261126-41` with the current Seller title |
| 04 | Mybacin grape-lime 20 sachets | `IC-004322` ×20 ซอง | `sc-copy-review-20261126-39` with the current Seller title |
| 05 | Mybacin strawberry 20 sachets | `IC-005366` ×20 ซอง | `sc-copy-review-20261126-40` with the current Seller title |
| 06 | Mybacin lychee 20 sachets | `IC-005715` ×20 ซอง | `sc-copy-review-20261126-38` with the current Seller title |
| 10 | Bepanthen ointment 100 g | `IC-004429` ×1 หลอด | Same contract, reusable from 9 Dec |
| 27 | SOS Plus 1,000 mL carton | `IC-005939` ×10 or ×12 ขวด by period | See confirmed periods below |
| 39 | Durex Fetherlite 1 box of 3 | `IC-000068` ×1 ชิ้น | Same contract, reusable from 9 Dec |
| 40 | K-Y blue box 42 g | `IC-000213` ×1 ชิ้น | Same contract, reusable from 9 Dec |
| 43 | Deeday orange, blue label, 120 mL | `IC-005439` ×1 ขวด | Same contract, reusable from 9 Dec |
| 44 | CU Phar Zinc Plus 30 tablets | `IC-005992` ×1 กระปุก | See confirmed periods below |
| 49 | Accu-Chek Instant 50 strips | `IC-005668` ×1 กล่อง | Same contract, reusable from 9 Dec |
| 52 | Vicks honey-lemon 8 lozenges | `IC-004754` ×1 ซอง | `sc-copy-review-20261122-08` |
| 54 | Alsoff 5 L carton of 4 | `IC-005953` ×4 แกลลอน | `sc-copy-review-20261126-35` |
| 59 | Kleanglove blue XL | `IC-004186` ×1 กล่อง | `sc-copy-review-20261126-42` |
| 60 | Kleanglove blue L | `IC-003482` ×1 กล่อง | `sc-copy-review-20261122-18` |

The eight original records retain their source-order fingerprints and point to their existing current contracts via `reuseContinuationContractId`. For the four Mybacin options the archived and 9 Dec exports show the same native variation and carton GTIN. The 9 Dec listing description and the existing POS pack evidence both specify 20 base sachets. The Durex retail barcode identifies one sealed box with three pieces, which POS names one ชิ้น. The Accu-Chek base unit is one box of 50 strips.

## Dated versions

- [SOS Plus Seller listing](https://seller.shopee.co.th/portal/product/41836462905) used variation `311690776583` for both packs. The archived 8 Nov Sales and Basic captures and nine reviewed orders establish 10 bottles from 6–10 Nov. The first reviewed 12-bottle order is dated 12 Nov. The current Seller option and the photographed carton both say 12 bottles, and POS 004 has base factor 1, medium factor 10 and large factor 12. The 12-bottle POS carton barcode is `8859243308808`. The general listing description still says 10. The rules use the evidenced option label and Bangkok order creation date. The 11 Nov gap and a later order carrying the former 10-bottle label require review.
- [CU Phar Seller listing](https://seller.shopee.co.th/portal/product/56665551712) retains variation `406536636277`. The original orders and 26 Nov export establish one 30-tablet jar with GTIN `8856351009054` from 10–26 Nov. The 1–2 Dec review, 9 Dec export and live POS 004 master agree on one 30-tablet jar with GTIN `8856351001126` in the current version from 1 Dec. Orders with the native variation during the unverified 27–30 Nov interval require review.

Sales export and basic description filenames, source digests and row numbers are recorded with the approvals where used. The two exceptional POS master readbacks and the SOS carton photo are retained with the investigation evidence.

## Verification

Regression tests use new synthetic order numbers for all 15 current paths. They verify SKU, unit and multiplier with and without IDs and reject changed labels and incompatible SKUs. The two version tests exercise the confirmed historical period, the gap and the current period.

| Production source replay | Orders | Already passing source parts | Changed allocations | New holds | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| 5–12 Nov | 3,724 | 5,058 | 0 | 0 | Ready at ฿1,252,380.00 |
| 3–8 Dec | 2,728 | 3,586 | 0 | 0 | Ready at ฿823,732.00 |
| 3–9 Dec | 2,738 | 3,599 | 0 | 0 | 9 Dec BI still absent in the captured source |

This release is scoped to Seamless accounting-copy data and tests.
