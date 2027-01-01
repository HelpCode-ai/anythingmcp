// ESM-only, and only needed to run SSO flows; the routes are read, never run.
jest.mock('openid-client', () => ({}));

import 'reflect-metadata';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { blockedWhenPlanEnded, PLAN_ENDED_ROUTES } from './plan-ended.routes';

/**
 * Every route that is not a GET in the folders below carries a decision in
 * plan-ended.routes.ts. The controllers are read through Nest's own metadata,
 * so a new route, or a new controller in one of the folders, fails here until
 * someone decides whether it works after the plan has ended.
 */
const SRC = join(__dirname, '..');
const FOLDERS = ['connectors', 'adapters', 'file-search', 'usage-analytics', 'mcp-servers'];

function controllerFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(path);
    const source = entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts');
    return source && readFileSync(path, 'utf8').includes('@Controller(') ? [path] : [];
  });
}

// Loading the controllers compiles most of the backend once.
jest.setTimeout(180_000);

/** `<Controller>.<handler>` → HTTP method, for every route of the folders. */
function routesOf(folders: string[]): Map<string, string> {
  const routes = new Map<string, string>();
  for (const file of folders.flatMap((f) => controllerFiles(join(SRC, f)))) {
    for (const [name, value] of Object.entries(require(file) as Record<string, unknown>)) {
      if (typeof value !== 'function' || !Reflect.getMetadata('__controller__', value)) continue;
      for (const prop of Object.getOwnPropertyNames(value.prototype)) {
        const handler = value.prototype[prop];
        const method = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
        if (method !== undefined) routes.set(`${name}.${prop}`, RequestMethod[method]);
      }
    }
  }
  return routes;
}

let routes: Map<string, string>;
/** Licence and billing, the workspace, accounts and members: outside the table. */
let elsewhere: Map<string, string>;
beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  routes = routesOf(FOLDERS);
  elsewhere = routesOf(['license', 'organizations', 'users']);
});
afterAll(() => jest.restoreAllMocks());

describe('after the plan has ended: a decision for every route that writes', () => {
  it('finds the controllers', () => {
    expect(routes.size).toBeGreaterThan(100);
    for (const key of ['ConnectorsController.create', 'ToolsController.update', 'FileSearchController.activate']) {
      expect(routes.has(key)).toBe(true);
    }
  });

  it('lists every route that is not a GET', () => {
    const missing = [...routes].filter(([key, method]) => method !== 'GET' && !(key in PLAN_ENDED_ROUTES));
    expect(missing).toEqual([]);
  });

  it('lists no route that does not exist', () => {
    expect(Object.keys(PLAN_ENDED_ROUTES).filter((key) => !routes.has(key))).toEqual([]);
  });

  it('never blocks reading: no GET route is blocked', () => {
    expect([...routes].filter(([key, method]) => method === 'GET' && PLAN_ENDED_ROUTES[key] === 'blocked')).toEqual([]);
  });

  it('blocks removing a connector, a tool and a stored credential, and no other DELETE', () => {
    const deletes = (decision: string) =>
      [...routes].filter(([key, method]) => method === 'DELETE' && PLAN_ENDED_ROUTES[key] === decision).map(([key]) => key).sort();
    expect(deletes('blocked')).toEqual([
      'ConnectorsController.deleteMyCredential',
      'ConnectorsController.remove',
      'ToolsController.remove',
    ]);
    expect(deletes('open')).toEqual([
      'FileSearchController.cancelScan',
      'FileShareController.revoke',
      'McpConnectionsController.revoke',
      'McpServersController.delete',
      'UsageGroupsController.remove',
    ]);
  });

  it('blocks changing an MCP server', () => {
    expect(blockedWhenPlanEnded('McpServersController', 'update')).toBe(true);
    expect(blockedWhenPlanEnded('McpServersController', 'assignConnectors')).toBe(true);
  });

  it('blocks no route of the licence, the workspace and the accounts', () => {
    for (const key of [
      'LicenseController.checkoutLink',
      'LicenseController.billingPortal',
      'LicenseController.setLicenseKey',
      'ReactivationController.checkout',
      'OrganizationsController.deleteCurrent',
      'UsersController.deleteSelf',
    ]) {
      expect(elsewhere.has(key)).toBe(true);
    }
    const blocked = [...elsewhere.keys()].filter((key) => {
      const [controller, handler] = key.split('.');
      return blockedWhenPlanEnded(controller, handler);
    });
    expect(blocked).toEqual([]);
  });

  it('blocks nothing under an inherited name', () => {
    expect(blockedWhenPlanEnded('constructor', 'name')).toBe(false);
  });
});
