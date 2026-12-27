## Code facts with alean

- Before reading whole files for structure or impact, use `alean facts callers <symbol>`, `alean facts callees <symbol>` or `alean facts at <file>:<line>`.
- Before review, use `alean facts pr-context <base>` for changed symbols and `alean delta <A..B>` for files, dependencies and markers.
- Confirm unknown or empty results with a text search. Use the CLI when available. Otherwise search as usual.
