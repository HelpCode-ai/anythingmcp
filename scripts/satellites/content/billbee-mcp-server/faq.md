### Is there a Billbee MCP server?
Yes, this one. It connects Billbee to Claude, ChatGPT and Copilot through AnythingMCP: 17 tools. 9 read orders, products, customers, shipping providers and stock locations; 8 write.

### What do I need to connect it?
On AnythingMCP Cloud, two values: the e-mail you log in to Billbee with, and a separate API password you set under **Settings → Billbee API** in Billbee. Billbee asks integrations to use one application key for all their users, and Cloud provides it, so you do not request a key yourself. On a self-hosted server, a Billbee API key is needed as well: enter it on the connector, or set `BILLBEE_PLATFORM_API_KEY` in the server's environment. The Authentication section has the steps.

### Can the AI change orders in Billbee?
Yes. 8 of the 17 tools write: set an order's state, attach a tracking number, create a shipping label through a carrier connected in Billbee, change order fields, add order tags, create the invoice, change product fields and set an article's stock. Billbee can pass order states and stock on to the connected shops and marketplaces, and a shipped state can trigger a mail to the buyer. For a read-only setup, switch the 8 write tools off with their toggles on the connector, or leave them off the MCP server's role; the 9 read tools keep working.

### Can I look up an order by the marketplace's order number?
Yes. `billbee_get_order_by_extref` finds a Billbee order by the external reference from Amazon, eBay, Kaufland, OTTO or your shop.

### Does it work with ChatGPT and Copilot?
Yes. The same MCP server works in ChatGPT (with a public HTTPS URL such as AnythingMCP Cloud), GitHub Copilot in VS Code, Cursor and Claude Code.
