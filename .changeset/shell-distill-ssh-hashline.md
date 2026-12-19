---
"@criogaid/pi-shell-distill": patch
---

Recognize the whole remote command in `ssh host cat file.log`, so file contents read over SSH stay complete. Unwrap the text pages that current Hashline `read` returns to scripts, including partial and native ones. Results in the format of earlier Hashline `grep` versions stay in JSON.
