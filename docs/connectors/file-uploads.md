# File uploads from AI clients

Many connector tools send a file to the app: a listing photo or a digital download on Etsy, a
product image on a marketplace, a document to sign. Those tools take a **link** to the file,
because an MCP tool call carries text and cannot carry the file itself.

When the AI client created the file itself (for example Claude generated an image or a ZIP),
there is no public link. File uploads close that gap. The AI calls **`file_upload_link`** with the
file name and gets a reference such as `amcp-file:3f9c…`, which it passes to the connector tool
in place of the link (for example `file_url: "amcp-file:3f9c…"` on `etsy_upload_listing_file`).
AnythingMCP reads the file from its own storage and sends it to the app. Before that, the file has
to reach AnythingMCP, in one of three ways:

1. **From the AI's code sandbox**, with the `curl` command the tool returns. This only works when
   the sandbox may reach your AnythingMCP address (see below).
2. **In the upload box shown in the chat.** Apps that display MCP Apps (Claude on the web and on
   desktop) show a small box with the tool result. The user saves the file the AI created, picks it
   in the box, and the box tells the AI that the file is there.
3. **On the upload page in a browser** (`browser_upload_url`, `/upload/<token>` on your AnythingMCP
   address): the same thing outside the chat, for apps that do not show the box (ChatGPT, mobile
   apps). No sign-in: the link itself is the credential.

For tools where the app downloads the file itself from a URL (an image `src` in a product, for
example), the AI calls **`file_public_url`** with the reference after the upload and gets a direct
download link that works for one hour.

The upload tools appear on an MCP server only when one of its tools sends a file.
On the shared endpoint (`/mcp`, used by the AnythingMCP app in the Claude directory and by the
generic connection URL) they are run through `anythingmcp_run_write_tool` with `tool:
"file_upload_link"`, and the AI gives the user the upload page (`browser_upload_url`); the upload
box appears only on a server's own URL (`/mcp/<id>`).

## For programs and pages that already hold the file

A program that calls your MCP server, or a page inside an AI app that calls it through that app, and
has a small file in memory (a PDF it just made, for example) does not need the separate upload step.
It calls **`file_upload_content`**:

```json
{ "filename": "invoice.pdf", "content_base64": "JVBERi0xLjcK…" }
```

The answer has the `file_ref` (`amcp-file:3f9c…`) to pass as the file parameter of another tool, plus
the size, the SHA-256 and the time the file is deleted.

- The file can be up to **5 MB** before encoding, or less if the plan or the instance allows less.
  For larger files use `file_upload_link`.
- `content_base64` is standard base64 with its padding; line breaks are fine. Leave out the
  `data:…;base64,` prefix that a browser's `FileReader.readAsDataURL` puts in front. An empty
  or invalid value is refused and does not count as an upload. Compare the size or SHA-256 in the
  answer with your file to be sure that all of it arrived.
- Every other rule is the one of `file_upload_link`: each call counts as one upload of the day, program
  files are refused, the file is deleted after the same time, and the reference works only in the
  workspace that sent it.
- It is not meant for the AI itself: a model that types out base64 is slow and gets it wrong. The
  tool's description tells it to use `file_upload_link`.
- The call is not written to the call log and the content is not written to any server log. The upload
  record holds the file name, size, type and SHA-256, like for every other upload.

**A web page that calls AnythingMCP directly with `fetch`** is subject to the browser's cross-origin
rules (CORS). On self-hosted, add the page's origin to `CORS_ORIGIN`. AnythingMCP Cloud accepts no
other websites, so there the page's own server has to make the call. Do not put an API key into a page
that others can open. Check the file size in the page first: a request over 10 MB ends as a network
error in the browser, without a message.

On the shared endpoint (`/mcp`) with the fixed tool set (Cloud's default) run it through
`anythingmcp_run_write_tool` with `tool: "file_upload_content"`. Self-hosted lists your own tools on
`/mcp` by default (`MCP_SHARED_ENDPOINT_TOOLS=direct`) and the upload tools are not among them: use the
server's own URL (`/mcp/<id>`). Otherwise Cloud and self-hosted behave the same, each with its own
limits below. On self-hosted, a proxy in front of AnythingMCP must allow request bodies of 7 MB for a
5 MB file.

## Which AI clients can upload from their sandbox

- **Claude Team and Enterprise:** the organization owner allows `cloud.anythingmcp.com` (or your
  own AnythingMCP host) under Organization settings → Capabilities → code execution ("Package
  managers and specific domains", or "All domains"). Then the AI uploads by itself.
- **Claude Free, Pro and Max:** the sandbox reaches package managers only and there is no setting
  to allow another domain; `curl` answers "CONNECT tunnel failed, response 403". Use the upload box
  or the upload page.
- **ChatGPT:** its code tool has no network access. Use the upload page.
- **Claude Code, Cursor, n8n and your own agents** usually have network access already.

## Limits

| | Largest file | Uploads per day | Kept at once |
|---|---|---|---|
| Cloud trial (no card) | 25 MB | 50 | 500 MB |
| Cloud Starter | 50 MB | 150 | 2 GB |
| Cloud Team / Business | 100 MB | 500 | 10 GB |
| Cloud Enterprise | 200 MB | 5,000 | 50 GB |
| Self-hosted (every edition) | 100 MB, `FILE_UPLOADS_MAX_FILE_BYTES` | no limit, `FILE_UPLOADS_PER_DAY` | no limit, `FILE_UPLOADS_MAX_STORED_BYTES` |

- On Cloud, a workspace that needs more uploads per day than its plan can buy a higher daily
  count as an add-on (ask support), up to 10,000 uploads per day. It raises only the daily
  count, never lowers it below the plan's; the largest file and the space kept at once stay
  those of the plan. If a workspace has more than one active licence, the newest one sets the
  plan and the add-on, so the add-on belongs on the newest subscription.
- An upload link works **once**, for **15 minutes**, whichever way the file is sent (sandbox, box or page).
- A file is deleted **8 hours** after upload (`FILE_UPLOADS_TTL_HOURS` on self-hosted). Within
  that time the reference can be used again, for example for the same photo on several listings.
- Program files (`.exe`, `.sh`, `.js`, …) are refused.
- A public link (`file_public_url`) works for one hour and at most 50 downloads per file. It is
  only made for images (JPG, PNG, GIF, WebP), videos (MP4, MOV) and PDFs whose content matches
  the extension; ZIP files and other types can only be used by reference.

## Privacy and security

- A reference works only for tools of the workspace that uploaded the file. Another workspace
  gets the same "unknown or expired" answer as for a reference that never existed.
- Upload links and public links are random, signed and short-lived; only a hash of the upload
  token is stored.
- Anyone who has a public link can download that file until the link expires. Prefer the
  reference whenever the tool takes a file.

## Cloud and self-hosted

- **AnythingMCP Cloud:** files are kept in the same private storage as File Share, under a
  separate area that is emptied automatically.
- **Self-hosted:** every edition, Community included. Files go to the File Share storage
  (`FILES_STORAGE`: a local directory by default, or your S3 bucket). The backend deletes
  expired files every 10 minutes; no extra service is needed. Set `FILE_UPLOADS_ENABLED=false`
  to switch the feature off.
