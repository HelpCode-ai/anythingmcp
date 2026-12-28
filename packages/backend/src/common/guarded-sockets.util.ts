import { AsyncLocalStorage } from 'async_hooks';
import * as dns from 'dns';
import { isIP, LookupFunction, Socket, SocketConnectOpts } from 'net';
import { networkInterfaces } from 'os';
import { SsrfBlockedError, resolveSafeOutboundHost } from './ssrf.util';

/**
 * Applies the outbound host policy (ssrf.util) to the address a TCP socket
 * really connects to, for client libraries that open their own sockets and
 * offer no hook for it.
 *
 * Checking the host of a connection string beforehand is not enough:
 *
 * - the library looks the name up again, and DNS can answer differently;
 * - the server can send the client on to another address (SQL Server routing,
 *   MongoDB replica set members, Oracle redirects, SAP HANA tenant
 *   databases), which the connection string never named.
 *
 * Inside {@link withGuardedSockets} every socket the callback opens, and every
 * socket opened by what it starts (timers, monitors), checks its target as it
 * connects and connects to exactly the address that was checked. Everything
 * else in the process is left alone.
 */
const guarded = new AsyncLocalStorage<true>();

export function withGuardedSockets<T>(fn: () => Promise<T>): Promise<T> {
  install();
  return guarded.run(true, fn);
}

let installed = false;

/**
 * `Socket.prototype.connect` is the one method every TCP and TLS client
 * connection goes through (net.connect, tls.connect, new Socket().connect).
 * Replaced on first use, so an instance that never needs it never has it.
 */
function install(): void {
  if (installed) return;
  installed = true;
  const connect = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
  Socket.prototype.connect = function guardedConnect(this: Socket, ...args: unknown[]): Socket {
    if (!guarded.getStore()) return connect.apply(this, args);
    const { options, callback } = readConnectArgs(args);
    const target = guardedOptions(options);
    return callback ? connect.call(this, target, callback) : connect.call(this, target);
  } as typeof Socket.prototype.connect;
}

type ConnectOptions = Partial<{ host: string; port: number | string; path: string; lookup: LookupFunction }>;

/** The argument forms of `socket.connect`, as Node reads them. */
function readConnectArgs(args: unknown[]): { options: ConnectOptions; callback?: () => void } {
  // net.connect passes on the [options, callback] pair it has already read.
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const last = list[list.length - 1];
  const callback = typeof last === 'function' ? (last as () => void) : undefined;
  const first = list[0];
  if (typeof first === 'object' && first !== null) return { options: first, callback };
  // (path) or (port[, host])
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { options: { path: first }, callback };
  return {
    options: {
      port: first as number | string,
      ...(typeof list[1] === 'string' ? { host: list[1] } : {}),
    },
    callback,
  };
}

/**
 * The same connection with the policy as its name lookup. Node skips the
 * lookup for a literal IP, so that one is passed as a placeholder name: the
 * lookup below then answers with the literal itself, once it is checked. A
 * refusal reaches the client library as an ordinary connection error.
 */
function guardedOptions(options: ConnectOptions): SocketConnectOpts {
  const { path, ...rest } = options;
  if (path != null) {
    return { ...rest, host: PLACEHOLDER, port: 1, lookup: refuseUnixSocket };
  }
  const host = options.host || 'localhost';
  return {
    ...rest,
    host: isIP(host) ? PLACEHOLDER : host,
    lookup: checkedLookup(host),
  } as SocketConnectOpts;
}

/** Never looked up; `.invalid` is reserved, so it can never exist either. */
const PLACEHOLDER = 'checked-address.invalid';

const refuseUnixSocket: LookupFunction = (_name, _options, callback) =>
  callback(new SsrfBlockedError('SSRF guard: connections to a Unix socket are not allowed'), '', 0);

function checkedLookup(host: string): LookupFunction {
  return (_name, options, callback) => {
    // Outside the guarded context: the policy may read its allowlist from our
    // own database, on an internal address.
    guarded
      .exit(() => resolveSafeOutboundHost(host))
      .then((checked) => checked ?? lookUp(host))
      .then((addresses) => {
        const usable = usableAddresses(addresses, options);
        if (usable.length === 0) {
          throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
        }
        if (options.all) callback(null, usable);
        else callback(null, usable[0].address, usable[0].family);
      })
      .catch((err) => callback(err, '', 0));
  };
}

/** For an allowlisted host, which the policy does not resolve. */
async function lookUp(host: string): Promise<dns.LookupAddress[]> {
  const family = isIP(host);
  return family ? [{ address: host, family }] : dns.promises.lookup(host, { all: true });
}

/**
 * What Node's own lookup would have returned: the family that was asked for,
 * and with ADDRCONFIG (its default) no IPv6 address on a machine without IPv6.
 * Trying those would leave an IPv4 address only 250 ms to answer, because Node
 * limits each attempt as soon as there are several.
 */
function usableAddresses(addresses: dns.LookupAddress[], options: dns.LookupOptions): dns.LookupAddress[] {
  const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
  if (family === 4 || family === 6) return addresses.filter((a) => a.family === family);
  const v4 = addresses.filter((a) => a.family === 4);
  return v4.length > 0 && (options.hints ?? 0) & dns.ADDRCONFIG && !hasIpv6() ? v4 : addresses;
}

function hasIpv6(): boolean {
  return Object.values(networkInterfaces()).some((list) =>
    list?.some((i) => i.family === 'IPv6' && !i.internal && !i.address.startsWith('fe80')),
  );
}
