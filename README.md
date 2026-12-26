# assistant-service

Small WhatsApp auto-reply service. Replies to incoming direct messages on a
single linked WhatsApp number using a free language-model endpoint.

- `index.js` — service (WhatsApp socket + HTTP status page)
- `Dockerfile` — container build

Env vars: `WA_PHONE`, `PAIR_KEY`, `PUBLIC_URL`, `HF_TOKEN`, `BACKUP_REPO`, `BOT_NAME`.
