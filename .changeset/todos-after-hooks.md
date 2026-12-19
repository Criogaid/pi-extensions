---
"@criogaid/pi-todos": patch
---

Revalidate TaskRead and TaskWrite arguments after Pi’s tool_call hooks. Invalid edits now fail before they can produce unreadable task snapshots.
