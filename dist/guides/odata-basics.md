# OData basics for IFS Cloud

How to write ifs_read paths for any IFS projection: filters, enums, selecting, sorting and paging. Use it whenever you build a query by hand.

## Path shape

```
<Projection>.svc/<EntitySet>?$filter=((...))&$select=A,B,C&$orderby=A desc&$top=50
<Projection>.svc/<EntitySet>(KeyField='value')            one record by key
<Projection>.svc/<EntitySet>(Key1='a',Key2=10)/<Child>    a child collection of one record
```

Find the projection behind a screen with `ifs_find_screen`, and its entity sets and fields with `ifs_projection_spec`.

## Rules that differ from textbook OData

| Rule | Example |
|---|---|
| Wrap the whole filter in double parentheses | `$filter=((Company eq '10'))` |
| No space after the comma inside functions | `contains(tolower(Name),'steel')` |
| Enum values need the full type name | `Objstate eq IfsApp.CustomerOrderHandling.CustomerOrderState'Released'` |
| Escape a quote by doubling it | `Name eq 'O''Brien'` |
| A single record by key does not accept `$top` / `$skip` | `CompanySet(Company='10')` |

The enum type name is in `ifs_projection_spec` output (or the `$metadata` of the projection): `IfsApp.<Projection>.<EnumType>'<Value>'`.

## Useful operators

- Compare: `eq ne gt ge lt le`; combine with `and`, `or`, `not`
- Text: `contains(tolower(F),'x')`, `startswith(F,'x')`, `endswith(F,'x')`
- Dates: `OrderDate ge 2026-01-01` (no quotes); date-times `2026-01-01T00:00:00Z`
- Several values: `(Site eq 'A' or Site eq 'B')`

## Good habits

- Always `$select` the fields you need and set `$top` - IFS records are wide.
- Sort with `$orderby=Field desc`.
- Count only: `<EntitySet>?$filter=((...))&$count=true&$top=0`.
- More than a few hundred rows: use `ifs_export_csv` with the same path.
- For totals or joins across entities, a read-only query with `ifs_sql` on IFS views is often simpler (look views up with `ifs_describe`).
