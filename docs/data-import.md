# Excel data import

Open **Admin → Data import** and select a master-data type. The page shows the templates available to your account. Importing requires the same permission as creating that record in its department screen.

1. Download a fresh `.xlsx` template. The first sheet contains the headers and an example row. The **Help** sheet explains allowed values and references.
2. Replace the example with real records. Keep the column names and their order. Enter dates as `YYYY-MM-DD` and store identifiers with leading zeros as text. Use values in cells. Formulas are refused.
3. Upload the workbook and select **Dry run**. Correct the errors listed by Excel row number and run the check again. A dry run leaves master records unchanged.
4. After a successful check, select **Import** within one hour using that same file and account. The application checks every row again. If any row fails, the entire file rolls back.
5. Verify the file name, SHA-256 checksum, row count, user and time in the import log. The same workbook bytes can only be imported once per company, even under a different file name.

## Load order

| Import | Prepare first |
| --- | --- |
| Units of measure, warehouses | Use distinct codes. |
| Items | Create the base unit, category and any tax code referenced by ID. |
| Unit conversions, locations | Create the units, item where applicable, and warehouse referenced by ID. |
| Customers and vendors | Check tax IDs, payment terms and vendor bank and withholding details against the source records. |
| Customer contacts and addresses, vendor contacts | Import the parties first. Use their ERP record IDs. |
| Approved vendor source proposals | Create the vendor and item first. Attach evidence and obtain the usual QA approval after importing the proposal. |
| Price lists and price-list lines | Create the customer and applicable items. Import the list before its lines. |

Limit each workbook to 500 data rows and 500,000 bytes. Split larger files by type and load them in dependency order. Items, customers and vendors that start in draft still need their usual activation. Check the resulting records in the department screen before using them in transactions.
