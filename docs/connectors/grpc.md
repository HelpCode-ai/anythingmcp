# gRPC connector

Expose a unary gRPC method as an MCP tool. Each call sends one request and
receives one response. Import skips client, server and bidirectional streams.

## Connect a service

1. Under **Connectors**, create a **gRPC** connector. Enter the HTTPS origin,
   including the port if it differs from 443, e.g. `https://orders.example.com:50051`.
   The service definition supplies the method path.
2. For a private certificate authority, paste its PEM certificate under
   **TLS certificates (PEM)**. For mutual TLS, supply the client certificate
   chain and its matching private key together. AnythingMCP stores them in
   the encrypted connector credentials. Leave all certificate fields blank
   on an edit to keep them, or supply a complete replacement.
3. Set **gRPC metadata** for headers sent with every call, including reflection.
   For example, set `authorization` to `Bearer {{ORDERS_TOKEN}}` and supply
   `ORDERS_TOKEN` in the connector variables. If a variable still needs a value,
   choose **Import later**, save the variable and import from the connector page.
   A tool can override an individual header, regardless of case. Use printable
   ASCII text. Binary (`-bin`), transport and `grpc-*` headers are reserved.
4. Choose **Server reflection** (v1 or v1alpha) or **Upload a .proto file**.
   Files can be up to 1 MiB. Put the service and its message definitions in
   one file. The importer resolves bundled Google protobuf types in memory.
   For a multi-file project, use reflection or inline the other types.
   The importer uses comments on RPCs and fields in the file as tool and
   parameter descriptions.
5. **Test connection** checks the TLS channel. Run an imported tool to check
   method permissions and the request against the service.

Both self-hosted and Cloud connectors verify the server certificate and use
HTTP/2 over TLS. On Cloud, use a publicly reachable server. On a self-hosted
instance, an administrator can allow an internal server by adding its hostname
to the outbound allowlist in **Settings → Administration** or `SSRF_ALLOWED_HOSTS`.

## Example

```proto
syntax = "proto3";
package shop.v1;
message OrderRequest { uint64 order_id = 1; }
message OrderReply { string state = 1; }
service Orders {
  rpc Get(OrderRequest) returns (OrderReply);
  rpc Watch(OrderRequest) returns (stream OrderReply);
}
```

This imports one tool, `shop-v1-Orders-Get`, for `/shop.v1.Orders/Get`.
Call it with `{"orderId":"9007199254740993"}`. Field names use camel case.
Send 64-bit integers as decimal strings. JSON numbers also work for integers
from −9,007,199,254,740,991 to 9,007,199,254,740,991 within the field's range.
Use base64 strings for bytes and names for enums. A response could be
`{"state":"shipped"}`. Responses use decimal strings for 64-bit integers,
numbers for unrecognized enum values and the strings `"NaN"`, `"Infinity"`
and `"-Infinity"` for non-finite floating-point values.

Use the raw protobuf fields for well-known types. For example, a
`google.protobuf.Timestamp` is `{"seconds":"1700000000","nanos":0}` and a
`google.protobuf.Struct` is `{"fields":{"city":{"stringValue":"Berlin"}}}`.

## Limits

Each method can use up to 256 message and enum types with 2,048 fields and
enum values in total. An import can contain up to 1,000 unary methods and
20,000 type definitions across those methods. A type shared by several
methods counts once per method. The combined tool definitions must fit in
10 MiB. Split a larger service into smaller imports on separate connectors.

On both Cloud and self-hosted installations, the default unary response limit
is 2 MiB or the instance limit if lower. Set `endpointMapping.maxResponseBytes`
on a tool to override the default, subject to the same bounds as REST tools.

## Management API

Create a connector with `type: "GRPC"`, `baseUrl` and optional `headers`.
Use `authType: "NONE"` for the system trust store or `"CERTIFICATE"` with
`authConfig` fields `ca`, `cert` and `key` for custom trust or client certificates.
Restore certificates separately after importing a connector backup.

Send `POST /api/connectors/{id}/import` with `{"source":"grpc"}` to discover
methods by reflection, or add a `content` field with the text of the file.
`POST /api/connectors/{id}/import-spec` also uses reflection. An import is a
full service definition. Reimporting preserves metadata overrides for the same
RPC path and disables methods removed from the definition. If the file cannot be read or contains
only streaming methods, the import fails before updating tools.
