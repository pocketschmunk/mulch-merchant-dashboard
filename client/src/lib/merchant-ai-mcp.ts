import type { Requester } from './api';
import { storePath } from './api';

export const MERCHANT_AI_TOOLS = ['store_summary', 'verified_fees', 'verified_analytics', 'verified_orders', 'shopify_snapshot'] as const;
export const MERCHANT_AI_SCOPES = ['store.summary', 'fees.read', 'analytics.read', 'orders.read', 'shopify.read'] as const;
export type MerchantAiTool = typeof MERCHANT_AI_TOOLS[number];
export interface MerchantAiToken { id: string; name: string; scopes: string[]; createdAt: string | null; expiresAt: string | null; revokedAt: string | null }
export interface MerchantAiStatus {
  storeId: string; implemented: true; nativeVerified: false; schemaReady: boolean;
  assistant: { configured: boolean; model: string | null; catalogVerified: boolean; nativeVerified: false };
  mcp: { configured: boolean; endpoint: '/api/merchant-mcp'; protocolVersions: string[]; scopes: string[]; consentVersion: string; readOnly: true; tokens: MerchantAiToken[] };
  limits: { readsPerMinute: number; aiPerMinute: number; aiRequestsPerDay: number; aiTokenBudgetPerDay: number; maxQuestionCharacters: number; maxOutputTokens: number };
  message: string;
}
export interface MerchantAiAnswer { storeId: string; answer: string; model: string; usageTokens: number; reservedTokens: number; sources: Record<string, unknown>; truncated: boolean; nativeVerified: false; readOnly: true; warning: string }
export interface MerchantAiIssuedToken { storeId: string; token: MerchantAiToken; secret: string; warning: string }
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const integer = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const nullableString = (value: unknown) => value === null || typeof value === 'string';
const model = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value) && !/^(?:sk-|mcp_)/i.test(value);
const date = (value: unknown) => value === null || typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const unique = (value: unknown[]) => new Set(value).size === value.length;
function redacted(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (typeof value === 'string') return !/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\+\d[\d ()-]{7,}\d|\b(?:sk-|mcp_)[A-Za-z0-9_-]{16,}|\bBearer\s+\S+/i.test(value);
  if (Array.isArray(value)) return value.every(item => redacted(item, depth + 1));
  if (record(value)) return Object.entries(value).every(([key, item]) => !/customer|buyer|email|phone|address|password|secret|token[_-]?hash|api[_-]?key|client[_-]?secret|payment[_-]?id|order[_-]?reference|bank|card|routing|iban|^raw$|provider[_-]?(?:object|response)/i.test(key) && redacted(item, depth + 1));
  return value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
}
const token = (value: unknown): value is MerchantAiToken => record(value) && typeof value.id === 'string' && typeof value.name === 'string' && value.name.length <= 60
  && Array.isArray(value.scopes) && value.scopes.length > 0 && value.scopes.length <= 5 && unique(value.scopes) && value.scopes.every(scope => MERCHANT_AI_SCOPES.includes(scope))
  && ['createdAt', 'expiresAt', 'revokedAt'].every(key => date(value[key])) && redacted(value);
function identity(value: unknown, storeId: string): asserts value is Record<string, unknown> {
  if (!record(value) || value.storeId !== storeId || JSON.stringify(value).length > 64000) throw new Error('Merchant AI/MCP returned a malformed or different-store response. No result was used.');
}
export function validateMerchantAiStatus(value: unknown, storeId: string): MerchantAiStatus {
  identity(value, storeId);
  const assistant = value.assistant, mcp = value.mcp, limits = value.limits;
  if (value.implemented !== true || value.nativeVerified !== false || typeof value.schemaReady !== 'boolean' || typeof value.message !== 'string'
    || !record(assistant) || typeof assistant.configured !== 'boolean' || !nullableString(assistant.model) || typeof assistant.catalogVerified !== 'boolean' || assistant.nativeVerified !== false
    || assistant.configured && !model(assistant.model) || !assistant.configured && (assistant.model !== null || assistant.catalogVerified)
    || !record(mcp) || typeof mcp.configured !== 'boolean' || mcp.configured !== value.schemaReady || mcp.endpoint !== '/api/merchant-mcp' || mcp.readOnly !== true
    || mcp.consentVersion !== 'merchant-readonly-v1' || !Array.isArray(mcp.protocolVersions) || !mcp.protocolVersions.length || !unique(mcp.protocolVersions) || !mcp.protocolVersions.every(item => ['2025-06-18', '2025-03-26'].includes(String(item)))
    || !Array.isArray(mcp.scopes) || !mcp.scopes.length || !unique(mcp.scopes) || !mcp.scopes.every(scope => MERCHANT_AI_SCOPES.includes(scope)) || !Array.isArray(mcp.tokens) || mcp.tokens.length > 50 || !mcp.tokens.every(token)
    || !record(limits) || !['readsPerMinute', 'aiPerMinute', 'aiRequestsPerDay', 'aiTokenBudgetPerDay', 'maxQuestionCharacters', 'maxOutputTokens'].every(key => integer(limits[key]) && Number(limits[key]) > 0)
    || !redacted(value)) {
    throw new Error('Merchant AI/MCP status is malformed. No readiness was assumed.');
  }
  return value as unknown as MerchantAiStatus;
}
export function validateMerchantAiAnswer(value: unknown, storeId: string): MerchantAiAnswer {
  identity(value, storeId);
  if (typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 6000 || !model(value.model)
    || !integer(value.usageTokens) || Number(value.usageTokens) < 1 || !integer(value.reservedTokens) || Number(value.usageTokens) > Number(value.reservedTokens)
    || !record(value.sources) || !Object.keys(value.sources).length || Object.keys(value.sources).some(source => !MERCHANT_AI_TOOLS.includes(source as MerchantAiTool))
    || Object.values(value.sources).some(source => !record(source) || source.storeId !== storeId)
    || typeof value.truncated !== 'boolean' || value.nativeVerified !== false || value.readOnly !== true || typeof value.warning !== 'string' || !redacted(value)) throw new Error('The assistant response is malformed. No answer was used.');
  return value as unknown as MerchantAiAnswer;
}
export function validateMerchantAiIssuedToken(value: unknown, storeId: string): MerchantAiIssuedToken {
  identity(value, storeId);
  if (!token(value.token) || typeof value.secret !== 'string' || !/^mcp_[A-Za-z0-9_-]{43}$/.test(value.secret) || typeof value.warning !== 'string') throw new Error('Token issuance was not confirmed. Refresh the token list before retrying.');
  return value as unknown as MerchantAiIssuedToken;
}
export async function loadMerchantAi(api: Requester, storeId: string) { return validateMerchantAiStatus(await api<unknown>(storePath(storeId, 'ai-mcp')), storeId); }
export async function askMerchantAi(api: Requester, storeId: string, csrf: string, input: { question: string; sources: MerchantAiTool[]; accepted: true; period: string }) {
  return validateMerchantAiAnswer(await api<unknown>(storePath(storeId, 'ai-mcp/ask'), { method: 'POST', csrf, body: input }), storeId);
}
export async function readMerchantAiTool(api: Requester, storeId: string, csrf: string, name: MerchantAiTool, period = '30d') {
  const result = await api<unknown>(storePath(storeId, 'ai-mcp/tools'), { method: 'POST', csrf, body: { name, arguments: name === 'verified_analytics' ? { period } : {} } });
  identity(result, storeId);
  if (typeof result.source !== 'string' || !redacted(result)) throw new Error('The read tool returned no redacted source evidence.');
  return result;
}
export async function issueMerchantAiToken(api: Requester, storeId: string, csrf: string, input: { name: string; scopes: string[]; expiresInDays: number; accepted: true }) {
  return validateMerchantAiIssuedToken(await api<unknown>(storePath(storeId, 'ai-mcp/tokens'), { method: 'POST', csrf, body: { ...input, consentVersion: 'merchant-readonly-v1' } }), storeId);
}
export async function revokeMerchantAiToken(api: Requester, storeId: string, csrf: string, id: string) {
  const result = await api<unknown>(storePath(storeId, `ai-mcp/tokens/${encodeURIComponent(id)}`), { method: 'DELETE', csrf, body: {} });
  identity(result, storeId);
  if (result.id !== id || result.revoked !== true) throw new Error('Token revocation was not confirmed.');
}
