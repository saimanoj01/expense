# Nidhi OAuth Refresh Proxy (Cloudflare Worker)

A tiny, **100% stateless** Cloudflare Worker (zero dependencies, zero database/KV) that enables **persistent background sign-in** on the Nidhi (`saimanoj01/expense`) desktop and mobile PWA without popups, redirects, or cross-site cookies.

## How it works

1. When `VITE_GOOGLE_AUTH_PROXY_URL` is configured, Nidhi switches from Google's 1-hour implicit flow to standard **OAuth 2.0 Authorization Code + PKCE (`access_type=offline`, `prompt=consent`)**.
2. After you sign in once, this Worker exchanges the authorization code with Google, encrypts the returned `refresh_token` with **AES-256-GCM** (authenticated against your `Origin` and `Client ID` via AAD using `TOKEN_CIPHER_KEY`), and returns the sealed ciphertext to your device.
3. Whenever your 1-hour Google access token expires (or on PWA cold launch / resume), Nidhi silently calls `POST /refresh` in the background to mint a fresh access token. On explicit Sign Out, Nidhi calls `POST /revoke` to revoke the refresh token with Google.
4. **Privacy & isolation:** The Worker stores nothing and never sees your transactions, budgets, or Google Sheets. All Sheets/Drive traffic still goes directly from your browser to `googleapis.com`. Strict `ALLOWED_REDIRECT_URIS` prevents code exchange for unrelated paths on shared origins such as `saimanoj01.github.io`.

---

## One-time setup (~10 minutes)

### 1. Configure Nidhi's existing Google Cloud OAuth Client

Use Nidhi's **existing** GCP Web OAuth Client (the one already configured in `VITE_GOOGLE_CLIENT_ID`) so existing users keep their own isolated Google OAuth grant.

1. Open [Google Cloud Console → Google Auth Platform → Clients](https://console.cloud.google.com/auth/clients) and select Nidhi's existing **Web application** OAuth Client.
2. Verify **Authorized JavaScript origins** include:
   - `https://saimanoj01.github.io` (or your custom domain)
   - `http://localhost:3000`
   - `http://localhost:3001`
3. Verify **Authorized redirect URIs** include trailing slashes:
   - `https://saimanoj01.github.io/expense/`
   - `http://localhost:3000/`
   - `http://localhost:3001/`
4. Copy your **Client ID** and **Client Secret** (if your client has no secret yet or you lost it, click **Add secret**).
5. Open **Audience** (OAuth Consent Screen) and click **Publish App** to move from **Testing** → **In production**.
   - **Why (critical):** In Testing mode, Google hard-expires refresh tokens after **7 days**. Publishing to Production removes the 7-day cap so sessions persist indefinitely.
   - **Personal use / < 100 users:** Full Google app verification is **not** required. On a user's first sign-in after publishing, click **Advanced → Go to Nidhi (unsafe)** once.

### 2. Deploy the Worker (Cloudflare free tier)

Edit `ALLOWED_ORIGINS` and `ALLOWED_REDIRECT_URIS` in [`wrangler.toml`](./wrangler.toml) if your GitHub Pages account or custom domain differs, then run:

```bash
cd workers/oauth-proxy

# 1. Log in to Cloudflare once
npx wrangler login

# 2. Deploy the Worker to https://nidhi-oauth-proxy.<your-subdomain>.workers.dev
npx wrangler deploy

# 3. Set the 3 required secrets (stored encrypted on Cloudflare; live immediately)
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET

# 4. Generate and store a random 32-byte AES-256-GCM sealing key
openssl rand -base64 32 | npx wrangler secret put TOKEN_CIPHER_KEY
```

Verify the deployment:

```bash
curl https://nidhi-oauth-proxy.<your-subdomain>.workers.dev/health
# Expected: {"ok":true,"service":"nidhi-oauth-proxy","configured":true}
```

### 3. Connect Nidhi to your Worker

- **GitHub Pages production deployment (recommended):**
  In **Repository Settings → Secrets and variables → Actions**, add `VITE_GOOGLE_AUTH_PROXY_URL` as either a **Repository Variable** (recommended, since the Worker URL is public) or a **Repository Secret** set to `https://nidhi-oauth-proxy.<your-subdomain>.workers.dev`. `.github/workflows/deploy.yml` checks `vars.VITE_GOOGLE_AUTH_PROXY_URL || secrets.VITE_GOOGLE_AUTH_PROXY_URL`. Trigger the deploy workflow or push to `main`.
- **Local development:**
  Set `VITE_GOOGLE_AUTH_PROXY_URL` in your local `.env` (pointing either to your deployed Worker or to a local `npx wrangler dev` instance backed by a git-ignored `workers/oauth-proxy/.dev.vars` file).
- **Runtime testing override:**
  For local debugging or E2E testing, Nidhi also honors `localStorage.setItem('expense_google_auth_proxy_url', 'https://...')`.

---

## Rotating keys / revoking all sessions

Run `openssl rand -base64 32 | npx wrangler secret put TOKEN_CIPHER_KEY` to immediately invalidate every sealed refresh token issued by this Worker.
