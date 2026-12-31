# Ditushu data publishing

This plugin publishes local humanistic datasets as Ditushu knowledge bases. It is designed for scholars and editors who do not want to design database tables by hand: point it at a data file and an introduction, and it signs in, analyzes the schema, creates the knowledge base, and uploads the records while reporting per-record results.

## What it is for

- Turn an Excel worksheet, GeoJSON, Shapefile, a ZIP of Shapefiles (with their `.dbf`, `.prj`, and `.cpg` files), SQLite table, or Word table into a Ditushu knowledge base.
- Convert a Word project introduction into the knowledge-base description and infer field types from the data.
- Reproject `.prj` coordinates to longitude/latitude and put multiple layers from ZIP archives into one map.
- Build dictionary tables for low-cardinality categories and replace repeated values with related fields.
- Analyze large SQLite databases or SQLite files inside ZIP archives without publishing them: produce a data report, field inventory, table relationship diagram, and candidate publication slices.
- Show progress while uploading and finish with success, failure, skipped, and warning counts plus an error report.

## Using it

1. Ask in the conversation, for example: “Publish these files to Ditushu”, and attach the data and introduction.
2. Sign in through the temporary local login page opened by the plugin. The page is created by DeepSeek Harness and only listens on `127.0.0.1`; it shows which Ditushu host will receive the login request.
3. Wait for the `ditushu-login` job to finish, then let the plugin publish. Sign-in via the password method completes synchronously and is intended for headless or scripted use.
4. Uploading runs as a background job by default. Its progress and final counts appear in the job panel; the final result includes the knowledge-base links and the path to the JSON error report.

For a reviewable schema, inspect the files first. The returned `suggestedSchema` can be passed to the publish step or used to create the knowledge base separately from the upload.

## Upload behavior

Single-record upload is the default: each record is written individually, failures identify the row and reason, and the remaining records continue. Batch import is optional; it uses the platform import endpoint and falls back to single-record writes when the batch fails.

Records with type problems are handled selectively: a required field that cannot be converted fails the row; an optional field that cannot be converted is left empty, the record is still uploaded, and a data warning is counted. Geometry and related-value problems are also counted as data warnings.

A run with failed rows is marked as a failed job even if other rows were written, so a partial run is not mistaken for a clean upload. Counts, the error report, and retry guidance are included in the result. Resume skips rows that were already processed, including failed ones; failed rows are not retried automatically.

Single-record upload is one request per row, so very large tables or a slow server can take a long time. `concurrency` allows up to eight rows to be processed at once while keeping per-row calls and counts; a run can also be rebuilt in batch mode with `forceMode=true`, replacing main tables while keeping dictionary progress. Batch import may still fail on request size or timeout; the plugin then falls back to single-record writes.

## Maps and styling

When geometry fields are present, the plugin does not leave the map at the default style. It merges all geometry tables into one default map with a terrain basemap and generates maptalks styles from each layer's role and feature scale:

- Administrative layers from province to town appear progressively; lower levels and larger feature sets get labels later. Province boundaries are purple, prefecture boundaries red, and water features teal.
- Rivers are labeled along their lines, lakes use fills, and settlements use markers with collision-aware labels.
- `mapTitle` sets the map title. The initial view prioritizes settlement layers so distant islands do not pull the center away from the main data.
- Common CHGIS-style layer names and fields receive human-readable titles, and Chinese-name columns take priority over pinyin columns when choosing the title field.

## Large-database analysis

For databases with dozens or hundreds of tables and millions of rows, such as CBDB, use `ditushu_analyze` first. It only analyzes: it does not create or upload anything. It supports SQLite files and ZIP archives containing SQLite. It reports table sizes, fields, primary keys, sample values, candidate relationships, and risk levels, and writes a Markdown report, a field inventory, a Mermaid relationship diagram, and structured JSON.

When the database has no foreign-key constraints, relationships are inferred from primary/unique columns and naming rules and are marked with a confidence level; they are candidates, not formal constraints. The report groups candidate publication scopes into topics such as people, relationships, offices, places, texts, institutions and events, and prompts the user to choose tables, row limits, one or multiple knowledge bases, and cross-book relationships. Tables above 100,000, 500,000, and 1,000,000 rows receive graduated warnings; loading everything at once is not recommended.

## Multiple books and cross-book links

`ditushu_publish_multi` takes a list of books and relations. Each book chooses a title, tables, optional field subsets, and per-table row limits. Each relation names a source book/table/column and a target book/table/column. A target table uses the target column as its document key (`idField`), and the source table gets a cross-book `foreign` field. A background job uploads target books first and dependent books afterward.

Target tables are always uploaded one record at a time so document keys are preserved; batched import is used only for ordinary tables that do not need stable IDs. A small production verification used places → people → kin with two references to the same target table and confirmed the target keys, cross-book foreign fields, and resolved references.

## Chinese table/field names and descriptions

The plugin includes built-in metadata for common sources and CBDB English tables and fields: table titles, table descriptions, Chinese field titles, and field hints. CBDB tables such as `BIOG_MAIN`, `ALTNAME_DATA`, `STATUS_DATA`, and `ENTRY_DATA` become “人物主档”, “人物别名”, “身份与社会地位”, and “入仕与科举”; fields such as `c_personid` and `c_name_chn` get Chinese titles and short descriptions. Auto-generated dictionary tables use the field's Chinese name. Unknown tables/fields keep their original names and receive a source-column hint.

## Mixed GeoJSON and administrative styling

A GeoJSON FeatureCollection containing polygons, lines, and points is split into separate tables by geometry type. For example, the Tianditu province file produces a province-polygon table and a boundary-line table; the city file is split similarly. Polygons also produce a label-point table. The representative point is the centroid of the largest effective polygon (outer-ring area minus holes); if that centroid lies outside a concave polygon or inside a hole, the plugin instead uses a pole-of-inaccessibility point (polylabel) and checks that it is inside the polygon. A scanline fallback handles unusual degenerate geometry, and no label is created if no interior point can be found, so a name never lands in another administrative region. Label layers use text-only province-label/prefecture-label styles instead of duplicating labels on polygon layers.

Province and city polygons use purple and red boundaries with light fills and zoom-dependent visibility. Province polygons and names appear at smaller scales; city polygons and names appear after zooming in. Boundary lines do not get labels. Polygons, boundary lines, labels, and the terrain basemap are merged into one maptalks map.

Color themes switch by subject instead of using CHGIS purple/red/green everywhere: Tianditu/Chinese province-city-county data uses modern colors—bright blue `#2563EB` for provinces, orange `#F97316` for cities, emerald `#10B981` for counties, with darker labels. CHGIS and other historical geography data keep the original purple, red, and lake-teal palette.

## Appending to an existing knowledge base

`ditushu_add_to_book` reads new tables, generates schema only for those new tables, merges them with the existing plan, rebuilds the full map and styles, and can update the book title, description, and tags. Existing table progress is preserved; only new tables are uploaded. The map extent is recalculated across all layers, and new polygons, boundaries, and label layers join the same map. The knowledge base must have been created by the plugin and retain its publish plan.

## Di Map Editor .ageeye projects

`.ageeye` is an editor project JSON. The reader supports the older flat `layers` + `begin` + `tileLayer` format and the newer `layers` array + `features` node table. The plugin splits tables by feature layer and geometry family, keeping `名称` and `备注`, using the editor style legend as `类别`, and the layer tree as `分组`. Generic “标注图层” layers become “地点/线路/区域” by geometry.

The style translation preserves colors, line width, opacity, fills, text size and color, line labels, and zoom visibility. Multiple style categories are separated with map style `filter` entries. Editor point icons are approximated with small dots, and point labels are placed outside the dot using `textOrientation` / `textOffset` instead of covering it; line and polygon labels still follow their geometry. Legacy basemap names are mapped to available platform bases. The project title, HTML description, tags, initial center, zoom, and map title become defaults; explicit tool arguments still take precedence.

## Local pending-data snapshot

`ditushu_snapshot` exports the schema, platform structure, a plan copy reconciled with the server, and the not-yet-uploaded records to a local directory. By default it reads the current signed-in site's table counts and advances the export start past rows already present on the server. Use `reconcile=false` for an offline export based only on local plan progress, or `includeUploaded=true` to export all rows. Each line of `pending/<tableId>.jsonl` is an upload document; rows that fail conversion, are skipped, or produce warnings are stored separately in `pending/<tableId>.issues.jsonl`. Batch-append main-table documents omit `_id`, while single-mode tables, tables with an `idField`, and dictionary tables keep `_id`. The snapshot stores no login cookies, does not upload or publish anything, and does not modify the live plan.

## Current boundaries

- New knowledge bases are private by default. Public listing still goes through Ditushu's review process; the plugin provides the owner edit link after sign-in.
- Related fields can target only local dictionary tables without their own data source. Cross-knowledge-base relations are not supported.
- The plugin does not release a version automatically and does not delete a failed knowledge base.
- A Shapefile without a `.prj` is imported in its stored coordinates; an unparsable `.prj` stops the read rather than producing a mislocated map.
- ZIP reading targets Shapefile layers, with a 512 MB archive limit; nested archives are not expanded recursively.
- The plugin does not save passwords. Login session cookies are kept in DeepSeek Harness credentials.
