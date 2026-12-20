import { useEffect, useRef, useState } from 'react';
import type { Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { Badge, Loading, Notice, Panel } from '../components/UI';
import { MERCHANT_AI_SCOPES, MERCHANT_AI_TOOLS, askMerchantAi, issueMerchantAiToken, loadMerchantAi, readMerchantAiTool, revokeMerchantAiToken } from '../lib/merchant-ai-mcp';
import type { MerchantAiAnswer, MerchantAiIssuedToken, MerchantAiStatus, MerchantAiTool } from '../lib/merchant-ai-mcp';

interface View { key: string; api: Requester; status: MerchantAiStatus | null; answer: MerchantAiAnswer | null; data: Record<string, unknown> | null; issued: MerchantAiIssuedToken | null; error: string; busy: boolean }
export function MerchantAiMcpPage({ store, api, csrf }: { store: Store; api: Requester; csrf: string }) {
  const key = `${store.id}:${store.shopDomain}:${store.plan}:${csrf}`;
  const current = useRef({ key, api, generation: 0, pending: false });
  if (current.current.key !== key || current.current.api !== api) current.current = { key, api, generation: current.current.generation + 1, pending: false };
  const empty = (): View => ({ key, api, status: null, answer: null, data: null, issued: null, error: '', busy: false });
  const [view, setView] = useState<View>(empty);
  const [question, setQuestion] = useState('');
  const [period, setPeriod] = useState('30d');
  const [sources, setSources] = useState<MerchantAiTool[]>(['store_summary', 'verified_fees', 'verified_analytics', 'shopify_snapshot']);
  const [aiConsent, setAiConsent] = useState(false);
  const [tool, setTool] = useState<MerchantAiTool>('store_summary');
  const [name, setName] = useState('');
  const [days, setDays] = useState(7);
  const [scopes, setScopes] = useState<string[]>(['store.summary']);
  const [mcpConsent, setMcpConsent] = useState(false);
  const visible = view.key === key && view.api === api ? view : empty();
  const status = visible.status;
  useEffect(() => {
    const captured = current.current;
    const generation = ++captured.generation;
    setView(empty()); setQuestion(''); setAiConsent(false); setMcpConsent(false); setName('');
    loadMerchantAi(api, store.id).then(value => {
      if (current.current === captured && captured.generation === generation) setView({ ...empty(), status: value });
    }).catch(error => {
      if (current.current === captured && captured.generation === generation) setView({ ...empty(), error: describeError(error) });
    });
    return () => { captured.generation++; };
  }, [key, api]);
  async function perform(action: (captured: typeof current.current, valid: () => boolean) => Promise<Partial<View>>) {
    const captured = current.current;
    if (captured.pending) return;
    captured.pending = true;
    const generation = ++captured.generation;
    const valid = () => current.current === captured && captured.generation === generation;
    setView(old => ({ ...(old.key === key && old.api === api ? old : empty()), error: '', busy: true, issued: null }));
    try {
      const changes = await action(captured, valid);
      if (valid()) setView(old => ({ ...old, ...changes, key, error: '', busy: false }));
    } catch (error) {
      if (valid()) setView(old => ({ ...old, answer: null, data: null, issued: null, error: describeError(error), busy: false }));
    } finally { if (valid()) captured.pending = false; }
  }
  const blocked = visible.busy || !status?.schemaReady || !csrf;
  const refresh = () => perform(async () => ({ status: await loadMerchantAi(api, store.id), answer: null, data: null }));
  return <div className="stack">
    <Panel title="Merchant store-data assistant">
      <div className="row"><Badge tone="blue">Read-only</Badge><Badge>Native integration not externally verified</Badge></div>
      <p className="muted">Ask about this paid-owned store’s recorded fees, ledger analytics and saved Shopify snapshot. No customer personal data, store writes, SQL, recovery or payment actions are exposed.</p>
      {visible.error && <Notice error>{visible.error}</Notice>}
      {!status && !visible.error ? <Loading /> : status && <>
        <Notice>{status.message}</Notice>
        <div className="data-row"><span>Production AI</span><span>{status.assistant.configured ? `${status.assistant.model} · ${status.assistant.catalogVerified ? 'catalog validated' : 'catalog validation required on first question'}` : 'Not configured — no sandbox credential fallback'}</span></div>
        <p className="muted">Limits: {status.limits.aiPerMinute} questions/minute, {status.limits.aiRequestsPerDay} questions/day, {status.limits.aiTokenBudgetPerDay.toLocaleString()} reserved tokens/day per store. Failed calls retain their reservation.</p>
        <p className="muted">This provider supports only a separately configured official OpenAI production endpoint. Configuration and catalog validation are not native verification. A timeout may still have incurred provider usage; failed questions are never retried automatically.</p>
      </>}
      <button className="button secondary" disabled={visible.busy} onClick={refresh}>Refresh capability status</button>
      <form className="stack" onSubmit={event => { event.preventDefault(); if (!blocked && aiConsent && sources.length && question.trim()) void perform(async () => ({ answer: await askMerchantAi(api, store.id, csrf, { question, sources, period, accepted: true }), data: null })); }}>
        <label>Question<textarea aria-label="Question" maxLength={2000} rows={4} value={question} onChange={event => setQuestion(event.target.value)} placeholder="Which recorded fees need review? How did ledger revenue change?" /></label>
        <label>Ledger period<select value={period} onChange={event => setPeriod(event.target.value)}>{['7d', '30d', '90d', '365d'].map(value => <option key={value}>{value}</option>)}</select></label>
        <fieldset><legend>Evidence to share</legend>{MERCHANT_AI_TOOLS.map(source => <label key={source} className="row"><input type="checkbox" checked={sources.includes(source)} onChange={event => setSources(old => event.target.checked ? [...old, source] : old.filter(item => item !== source))} />{source}</label>)}</fieldset>
        <label className="row"><input type="checkbox" checked={aiConsent} onChange={event => setAiConsent(event.target.checked)} />I consent to sending this question and selected non-customer store evidence to the configured production AI provider. I will not enter customer personal data or secrets.</label>
        <button className="button" disabled={blocked || !status?.assistant.configured || !aiConsent || !sources.length || !question.trim()}>{visible.busy ? 'Reading…' : 'Ask assistant'}</button>
      </form>
      {visible.answer && <section aria-label="Assistant answer"><h3>Generated interpretation</h3><p style={{ whiteSpace: 'pre-wrap' }}>{visible.answer.answer}</p><Notice>{visible.answer.warning}{visible.answer.truncated ? ' Answer was truncated.' : ''}</Notice><p className="muted">Model: {visible.answer.model} · reported {visible.answer.usageTokens} tokens · reserved {visible.answer.reservedTokens}</p><details><summary>Exact source evidence</summary><pre style={{ overflow: 'auto', maxHeight: 400 }}>{JSON.stringify(visible.answer.sources, null, 2)}</pre></details></section>}
    </Panel>
    <Panel title="Run a real read-only store tool">
      <p className="muted">These backend reads work independently of an AI provider. Amounts remain exact strings in minor units; unknown is not zero. Shopify is cached metadata, not payment/fulfillment proof.</p>
      <div className="row"><select aria-label="Read-only tool" value={tool} onChange={event => setTool(event.target.value as MerchantAiTool)}>{MERCHANT_AI_TOOLS.map(value => <option key={value}>{value}</option>)}</select><button className="button" disabled={blocked} onClick={() => perform(async () => ({ data: await readMerchantAiTool(api, store.id, csrf, tool, period), answer: null }))}>Read selected tool</button></div>
      {visible.data && <pre aria-label="Store tool result" style={{ overflow: 'auto', maxHeight: 400 }}>{JSON.stringify(visible.data, null, 2)}</pre>}
    </Panel>
    <Panel title="Scoped merchant MCP access">
      <p>Endpoint: <code>{status?.mcp.endpoint ?? '/api/merchant-mcp'}</code>. Use an MCP client supporting Streamable HTTP, a bearer Authorization header and negotiated session/version headers. Sessions expire within one hour. SSE streaming is not offered.</p>
      <p className="muted">Supported negotiated revisions: {status?.mcp.protocolVersions.join(', ') ?? '2025-06-18, 2025-03-26'}. Send initialize, then notifications/initialized, then tools/list or tools/call. Standard _meta request metadata is accepted but never used as tool arguments or authority. Clients requiring OAuth discovery or newer-only revisions are not supported.</p>
      <p className="muted">Tokens grant only the selected read scopes of this store, remain subject to paid access, and cannot call arbitrary tools or write operations. Save a token only in your trusted MCP client; never in a URL. Creating a token explicitly consents to that client reading its selected scopes.</p>
      <form className="stack" onSubmit={event => { event.preventDefault(); if (!blocked && mcpConsent && scopes.length && name.trim()) void perform(async (_, valid) => { const issued = await issueMerchantAiToken(api, store.id, csrf, { name, scopes, expiresInDays: days, accepted: true }); if (!valid()) return {}; const fallback = status ? { ...status, mcp: { ...status.mcp, tokens: [issued.token, ...status.mcp.tokens] } } : null; return { issued, status: await loadMerchantAi(api, store.id).catch(() => fallback) }; }); }}>
        <label>Client label<input maxLength={60} value={name} onChange={event => setName(event.target.value)} /></label>
        <label>Expires in days<input type="number" min={1} max={90} value={days} onChange={event => setDays(Number(event.target.value))} /></label>
        <fieldset><legend>Allowed scopes</legend>{MERCHANT_AI_SCOPES.map(scope => <label className="row" key={scope}><input type="checkbox" checked={scopes.includes(scope)} onChange={event => setScopes(old => event.target.checked ? [...old, scope] : old.filter(item => item !== scope))} />{scope}</label>)}</fieldset>
        <label className="row"><input type="checkbox" checked={mcpConsent} onChange={event => setMcpConsent(event.target.checked)} />I consent to this trusted client reading only these selected store-data scopes until expiry or revocation.</label>
        <button className="button" disabled={blocked || !mcpConsent || !scopes.length || !name.trim() || !Number.isInteger(days) || days < 1 || days > 90}>Create scoped token</button>
      </form>
      {visible.issued && <section aria-label="New MCP token"><Notice>{visible.issued.warning}</Notice><code style={{ overflowWrap: 'anywhere' }}>{visible.issued.secret}</code><p><button className="button secondary" onClick={() => setView(old => ({ ...old, issued: null }))}>Hide token permanently</button></p></section>}
      {status?.mcp.tokens.map(token => <div className="data-row" key={token.id}><div><strong>{token.name}</strong><p>{token.scopes.join(', ')}</p><small>Expires: {token.expiresAt ?? 'Unknown'} · {token.revokedAt ? 'Revoked' : token.expiresAt && Date.parse(token.expiresAt) <= Date.now() ? 'Expired' : 'Issued — current paid access still required'}</small></div><button className="button secondary" disabled={blocked || !!token.revokedAt} onClick={() => { if (window.confirm(`Revoke ${token.name}? This client will immediately lose read access.`)) void perform(async (_, valid) => { await revokeMerchantAiToken(api, store.id, csrf, token.id); return valid() ? { status: await loadMerchantAi(api, store.id) } : {}; }); }}>Revoke</button></div>)}
      {status?.schemaReady && !status.mcp.tokens.length && <p className="muted">No token has been issued for this store.</p>}
    </Panel>
  </div>;
}
