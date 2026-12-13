import { z } from 'zod';
import type { Permission } from './auth/rbac';
import { createApiKeyBody, createMerchantBody, createWalletBody, kybDraftBody } from './contracts';

interface Route {
  method: 'get' | 'post' | 'put';
  path: string;
  summary: string;
  tag: 'Auth' | 'Tenancy' | 'KYB' | 'Wallets' | 'System';
  /** undefined => public */
  permission?: Permission;
  idempotent?: boolean;
  body?: z.ZodType;
  success: number;
}

const ROUTES: Route[] = [
  { method: 'get', path: '/health', summary: 'Liveness + DB check', tag: 'System', success: 200 },
  { method: 'post', path: '/auth/token', summary: 'Exchange an API key (x-api-key) for a short-lived JWT', tag: 'Auth', success: 200 },
  { method: 'post', path: '/master-merchants', summary: 'Create a master merchant', tag: 'Tenancy', permission: 'master:create', idempotent: true, body: createMerchantBody, success: 201 },
  { method: 'post', path: '/master-merchants/{masterId}/sub-merchants', summary: 'Create a sub-merchant under a master merchant', tag: 'Tenancy', permission: 'sub:create', idempotent: true, body: createMerchantBody, success: 201 },
  { method: 'get', path: '/merchants', summary: 'List merchants visible to the caller', tag: 'Tenancy', permission: 'merchant:read', success: 200 },
  { method: 'get', path: '/merchants/{id}', summary: 'Get a merchant', tag: 'Tenancy', permission: 'merchant:read', success: 200 },
  { method: 'post', path: '/merchants/{id}/api-keys', summary: 'Create an API key scoped to a merchant (plaintext returned once)', tag: 'Tenancy', permission: 'apikey:manage', idempotent: true, body: createApiKeyBody, success: 201 },
  { method: 'put', path: '/merchants/{id}/kyb', summary: 'Create/update the KYB draft (only while DRAFT)', tag: 'KYB', permission: 'kyb:submit', body: kybDraftBody, success: 200 },
  { method: 'get', path: '/merchants/{id}/kyb', summary: 'Get the KYB case and its status', tag: 'KYB', permission: 'kyb:read', success: 200 },
  { method: 'post', path: '/merchants/{id}/kyb/submit', summary: 'DRAFT -> SUBMITTED; the worker syncs the decision from Interlace', tag: 'KYB', permission: 'kyb:submit', idempotent: true, success: 200 },
  { method: 'post', path: '/merchants/{id}/kyb/reopen', summary: 'REJECTED -> DRAFT', tag: 'KYB', permission: 'kyb:submit', idempotent: true, success: 200 },
  { method: 'post', path: '/merchants/{id}/wallets', summary: 'Create a CryptoConnect wallet (requires KYB PASSED)', tag: 'Wallets', permission: 'wallet:create', idempotent: true, body: createWalletBody, success: 201 },
  { method: 'get', path: '/merchants/{id}/wallets', summary: 'List wallets of a merchant', tag: 'Wallets', permission: 'wallet:read', success: 200 },
  { method: 'get', path: '/wallets/{walletId}', summary: 'Get a wallet with balances (minor units as strings)', tag: 'Wallets', permission: 'wallet:read', success: 200 },
];

const errorSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
      required: ['code', 'message'],
    },
  },
  required: ['error'],
};

export function buildOpenApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of ROUTES) {
    const parameters: unknown[] = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    }));
    if (r.idempotent) {
      parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 255 } });
    }
    (paths[r.path] ??= {})[r.method] = {
      tags: [r.tag],
      summary: r.summary,
      parameters,
      security: r.permission ? [{ ApiKey: [] }, { BearerJwt: [] }] : [],
      ...(r.permission ? { 'x-required-permission': r.permission } : {}),
      ...(r.body
        ? { requestBody: { required: true, content: { 'application/json': { schema: z.toJSONSchema(r.body) } } } }
        : {}),
      responses: {
        [String(r.success)]: { description: 'Success' },
        default: { description: 'Error', content: { 'application/json': { schema: errorSchema } } },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Card Issuing Hub API',
      version: '0.1.0',
      description:
        'Money amounts are integers in minor units, serialised as decimal strings (bigint-safe). ' +
        'All POST endpoints that create or change state require an Idempotency-Key header.',
    },
    paths,
    components: {
      securitySchemes: {
        ApiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' },
        BearerJwt: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
    },
  };
}
