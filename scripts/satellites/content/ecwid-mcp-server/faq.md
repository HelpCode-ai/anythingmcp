### Is there an Ecwid MCP server?
Yes, this one. It connects the Ecwid REST API v3 to Claude, ChatGPT and Copilot through AnythingMCP: 20 tools for the store profile, products, prices, stock, images, promotions, categories, orders and customers.

### What do I need to connect my store?
Your numeric Store ID (it is in your Ecwid control panel URL) and an access token. Create the token in Ecwid under My Profile → My Apps → Create App, or use a personal token from your control panel. Either works as the Bearer token. You paste the token in; AnythingMCP does not run a sign-in flow for Ecwid, so there is no redirect URL to register. The token needs the access scopes of the tools you use, for example `update_catalog` to change products and images, and `read_promotion`, `create_promotion` and `update_promotion` for promotions.

### Can the AI change my store?
Yes, twelve tools write: create and update product; set the package size; set and delete the main product image; add, reorder and delete gallery images; create, update and delete promotions; and update order. The product update covers price, sale price, quantity discounts, the EU lowest price, stock settings and weight, and takes effect in the live store at once. Setting the main image replaces the current one; a gallery image is added to the ones already there. The order tool can change the payment status, the fulfilment status, the tracking number and the shipping method. Three tools delete for good: a gallery image, the main image and a promotion. They are installed switched off; an admin switches on the ones you need on the connector's page (**MCP Tools** → **Enable**). No tool deletes a product. If the AI should only look, leave those twelve tools off the MCP server's role.

### What can it not do?
Ecwid's product search cannot sort by sales or filter by stock level, so there is no direct "best sellers" or "low stock" view; the AI reads quantities from the products it finds. Discount coupons, prices and stock of single product variations, subscriptions, payment gateways, themes and storefront settings are out of scope.

### How many results come back at a time?
Up to 100 per call (the `offset` and `limit` parameters page through more).

### Does it work with ChatGPT and Copilot?
Yes. The same MCP server works in ChatGPT (with a public HTTPS URL such as AnythingMCP Cloud), GitHub Copilot in VS Code, Cursor and Claude Code. The adapter has not been run against a live Ecwid store yet; if you try it, please report what works.
