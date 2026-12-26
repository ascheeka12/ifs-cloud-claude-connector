# Configuration changes in IFS

How to make safe configuration changes - custom fields, custom events and Quick Reports - and what each one affects. Use it before any change in IFS.

## The safe sequence

1. Find out what exists: `ifs_custom_fields`, `ifs_events`, `ifs_quick_report` (search).
2. Check names: `ifs_describe` for tables, views and columns.
3. Test SQL first with `ifs_sql` (for Quick Reports and event actions that select data).
4. Run the change tool **without** apply - a dry run that lists every call.
5. Show the dry run to the user and wait for a clear yes.
6. Run the same call with `apply: true`. The answer reads the result back.

Production and read-only environments never change. Every applied call is recorded in the audit log on this PC.

## What each change affects

| Change | Effect | Watch out |
|---|---|---|
| Custom field (create + approve) | Defined, not yet visible | Needs Publish before the column exists |
| Publish custom fields | Regenerates the entity's `_CFT` table, `_CFV` view and package | Publishes **everyone's** approved changes on that entity |
| First custom field of an entity | IFS starts the entity's configuration with it | Not possible on LUs of type Utility: they have no custom-field table |
| Delete a custom field | Removes the definition of an unpublished field | Published fields: disapprove, publish and delete in IFS itself, their values are lost |
| Custom event | Fires on insert/update/delete of the table | An enabled action runs inside users' transactions - an error blocks their save |
| Id of a custom event | IFS names the event's database triggers after it | 26 characters at most, and not used on any other LU: two events with one id stop each other |
| Event action SQL | Runs as Execute Online SQL | Start disabled; enable after review |
| Quick Report | Created for you; projection granted to FND_QUICK_REPORTS | Publish shares it with every permission set that can read its views |

## Event action SQL tips

- Use `&NEW:COLUMN` / `&OLD:COLUMN` for the row values (declare them as event parameters).
- Keep actions short; call an existing API package procedure rather than writing large blocks.
- Wrap risky code so it cannot block the user's transaction unless that is intended.

## Configuration packages

Items that belong to a configuration package (ACP) cannot be deleted directly in IFS. Take them out of the package in IFS first, and only when the package owner agrees.
