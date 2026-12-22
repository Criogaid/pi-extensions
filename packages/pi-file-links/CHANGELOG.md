# @criogaid/pi-file-links

## 0.1.1

### Patch Changes

- 4859d4e: The plugin moves into the pi-extensions workspace and still installs independently. Documentation is available in English and Simplified Chinese.
- a4150cd: Move the extension entry from `extensions/file-links.ts` to `src/index.ts`. Package installs pick up the new path from the manifest; a setting or `-e` flag that points at the old file must use the new path.
- e1c002f: On a Pi older than the documented minimum, the extension now stops at load with an error naming the required version instead of failing during a call.

## 0.1.0

Make local file links clickable in terminals that support OSC 8.
