### Is there an Ecwid MCP server?
Yes, this one. It connects the Ecwid REST API v3 to Claude, ChatGPT and Copilot through AnythingMCP: 37 tools for the store profile, products, options, prices, stock, images, promotions, categories, orders and customers.

### What do I need to connect my store?
Your numeric Store ID (it is in your Ecwid control panel URL) and an access token. Create the token in Ecwid under My Profile → My Apps → Create App, or use a personal token from your control panel. Either works as the Bearer token. You paste the token in; AnythingMCP does not run a sign-in flow for Ecwid, so there is no redirect URL to register. The token needs the access scopes of the tools you use, for example `update_catalog` to change products, options, images and categories, `create_catalog` to create products and categories, and `read_promotion`, `create_promotion` and `update_promotion` for promotions.

### Can the AI change my store?
Yes, 26 tools write. They create and update products; set options and their price adjustments, related products, a ribbon, "Pay what you want", the EU guarantee label and the package size; set, add, reorder and delete images; add gallery videos; create, update, reorder and delete categories and set their image; create, update and delete promotions; and update orders. Changes take effect in the live store at once. Setting the main image replaces the current one; a gallery image is added to the ones already there. The order tool can change the payment status, the fulfilment status, the tracking number and the shipping method. Four tools delete for good: a gallery image, the main image, a promotion and a category. They are installed switched off; an admin switches on the ones you need on the connector's page (**MCP Tools** → **Enable**). No tool deletes a product. If the AI should only look, leave the writing tools off the MCP server's role.

### Can the AI change product options without losing the others?
Ecwid stores the options of a product as one list, so the AI reads the list first, changes what you asked for and sends the complete list back; the answer shows the options as saved. A choice can change the price by a percentage or a sum, for example 0% and +25%. If the product has variations, renaming or removing an option or choice they use is left to the Ecwid admin, because Ecwid does not document what happens to the variations.

### Can I use an image that is not online?
Yes. Upload the file to AnythingMCP (the AI gives you an upload link) and it goes from there straight to Ecwid as a product, gallery or category image, without a public link.

### My connector does not have these tools. Why?
It was installed before they existed. An admin opens the connector's page and clicks **Apply update**. Tools that delete arrive switched off; the tools you already had stay on or off as they were.

### What can it not do?
Ecwid's product search cannot sort by sales or filter by stock level, so there is no direct "best sellers" or "low stock" view; the AI reads quantities from the products it finds. Ecwid's API has no field for the withdrawal period of a product and no call for the "Buy Now" button code. Discount coupons, prices and stock of single product variations, subscriptions, payment gateways, themes and storefront settings are out of scope.

### How many results come back at a time?
Up to 100 per call (the `offset` and `limit` parameters page through more).

### Does it work with ChatGPT and Copilot?
Yes. The same MCP server works in ChatGPT (with a public HTTPS URL such as AnythingMCP Cloud), GitHub Copilot in VS Code, Cursor and Claude Code. The adapter has not been run against a live Ecwid store yet; if you try it, please report what works.
