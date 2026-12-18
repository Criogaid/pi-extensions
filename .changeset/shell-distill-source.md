---
"@criogaid/pi-shell-distill": patch
---

Ship the TypeScript source instead of compiled `dist/` files; Pi loads it directly, so a source install no longer needs `npm run build`. Declare the Node.js 22.19 requirement in `engines`.
