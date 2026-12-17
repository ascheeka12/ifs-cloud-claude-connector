# Writing a guide

The format for a new guide saved with ifs_guide_save: one IFS screen or business process, with the projection, entity sets, filters, fields and examples that answer real questions.

## When to write one

After you have worked out how to answer a question for an area no guide covers yet (with `ifs_find_screen`, `ifs_projection_spec` and `ifs_read`), offer the user to save it. Next time the answer is direct and needs no exploring.

## Template

````markdown
# <Area name, e.g. Customer orders>

<One line: what it covers and when to use it - ifs_guide matches on this line.>

Projection: `<Projection>.svc` (screen: <menu path from ifs_find_screen>)

## Entity sets

| Entity set | What it holds | Key |
|---|---|---|
| `<EntitySet>` | ... | `Field='..'` |

## Fields worth selecting

| Field | Meaning | Notes (type, enum values) |
|---|---|---|

## Common questions

### <Question in the user's words>
```
<Projection>.svc/<EntitySet>?$filter=((...))&$select=...&$top=50
```

## Enum values

`IfsApp.<Projection>.<EnumType>'<Value>'` - list the values seen.

## Changes (only if verified)

The exact ifs_write call (method, path, body), and what IFS checks.
````

## Rules

- Use real field names confirmed with `ifs_read`; never invented ones.
- Name the file after the area: `sales-customer-orders`, `purchase-requisitions`.
- Keep company data out of the guide (no customer names or amounts); placeholders only.
- Mark write sections as verified only after they worked on a test environment.
