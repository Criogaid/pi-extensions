---
"@criogaid/pi-file-links": patch
---

Move the extension entry from `extensions/file-links.ts` to `src/index.ts`. Package installs pick up the new path from the manifest; a setting or `-e` flag that points at the old file must use the new path.
