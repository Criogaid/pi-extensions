---
"@criogaid/pi-openai-ws": patch
---

Reject WebSocket handshake and idle timeouts above 2,147,483,647 ms before connecting. Node could otherwise shorten the wait to 1 ms or throw after opening a socket.
