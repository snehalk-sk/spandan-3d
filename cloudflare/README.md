# Spandan Cloudflare preview

This branch keeps the original storefront, WhatsApp custom print form and dashboard. Cloudflare Workers serves static assets and handles the API. D1 stores the live catalogue, orders, settings and new uploads. Only the allowlisted public files and admin UI are copied to the assets directory.

## Preview setup

Connect this branch to a new Cloudflare Worker named `spandan-store-preview`. Use the repository root. The Wrangler build hook runs `node cloudflare/build.mjs`. Deploy with `npx wrangler@4 deploy`. Wrangler automatically provisions a D1 binding named DB on the first deployment. Check the binding before redeploying. Keep the current custom domain and production branch unchanged until verified.

The first API request creates the tables and imports the single published product and home image once. Four WebP files cover all five original references. The source contained no orders or custom requests at export. Check for new records, changed stock or prices in Supabase before launch. Do not run initial.sql on an existing store. New photos and videos use chunked D1 storage with a 20 MB file limit. Monitor D1 usage, especially for videos. Deleting a product leaves its media in place.

## Access and testing

Set ADMIN_PASSWORD as a private Worker secret using a long random ASCII password of at least 16 characters. Sign in at /admin with username admin. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET as Worker secrets using a matching test pair first. Never commit keys. Without secrets, checkout and administration stay disabled. The Worker requires captured payments and checks the amount against current catalogue prices. Test successful payment, failed payment, cancellation and stock updates before switching to live credentials. Payments that lose the browser callback require manual reconciliation with Razorpay. Stock is deducted when payment is confirmed, with no reservation during checkout.

Run `node --test tests/*.cjs cloudflare/test.mjs` with Node 24. Run `npx wrangler@4 dev --local` for a separate local D1 preview. Check /shop.html, /product.html?id=1, /cart.html, /checkout.html, /custom-print.html and /admin. Confirm the two WhatsApp numbers in the existing content before launch. No DNS records are changed by this code.
