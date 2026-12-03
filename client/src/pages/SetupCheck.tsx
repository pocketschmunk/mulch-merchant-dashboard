import { useEffect, useMemo, useRef, useState } from 'react';
import type { Requester } from '../lib/api';
import { createSetupCheckController, initialSetupCheckState, setupCheckActions } from '../lib/setup-check';
import type { SetupCheckState } from '../lib/setup-check';
import { navigate } from '../lib/navigation';
import { Badge, Loading, Notice, Panel } from '../components/UI';

export function SetupCheckEvidence({ state }: { state: SetupCheckState }) {
  if (state.error) return <Notice error>{state.error}</Notice>;
  if (state.busy || !state.checks) return <Loading text="Checking this store’s setup evidence…" />;
  const accountIds = new Set(['plan', 'shopify', 'country', 'consent']);
  const groups = [
    { title: 'Your merchant setup', checks: state.checks.filter(check => accountIds.has(check.id)) },
    { title: 'Historical sandbox proof · last 30 days', checks: state.checks.filter(check => check.id.startsWith('sandbox-')) },
    { title: 'Live launch remains blocked', checks: state.checks.filter(check => !accountIds.has(check.id) && !check.id.startsWith('sandbox-')) },
  ];
  return <div className="stack">{groups.filter(group => group.checks.length > 0).map(group => <div key={group.title}>
    <h3>{group.title}</h3>
    {group.checks.map(check => {
      const action = setupCheckActions[check.id];
      return <div className="data-row" key={check.id}>
        <div><strong>{check.label}</strong><p className="muted">{check.detail}</p>
          {action && <a className="button small" href={action.path} onClick={event => {
            if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
              event.preventDefault(); navigate(action.path);
            }
          }}>{action.label} →</a>}
        </div>
        <Badge tone={check.status === 'verified' ? 'good' : 'warn'}>{check.status}</Badge>
      </div>;
    })}
  </div>)}</div>;
}

export function SetupCheck({ storeId, api }: { storeId: string; api: Requester }) {
  const identity = useMemo(() => ({ storeId, api }), [storeId, api]);
  const selected = useRef(identity); selected.current = identity;
  const [view, setView] = useState({ identity, state: initialSetupCheckState });
  const controller = useMemo(() => createSetupCheckController({
    storeId, api, isCurrent: () => selected.current === identity,
    onState: state => setView({ identity, state }),
  }), [identity]);
  useEffect(() => { void controller.activate(); return () => controller.dispose(); }, [controller]);
  const state = view.identity === identity ? view.state : { ...initialSetupCheckState, busy: true };
  return <Panel title="Merchant setup & sandbox evidence" action={<button className="button small" disabled={state.busy} onClick={() => void controller.refresh()}>Refresh checks</button>}>
    <Notice>Sandbox checkout proof is fake-money history, not live-payment approval. It does not verify KYC, payouts, fulfillment or customer subscription renewals.</Notice>
    <p className="muted">Setup evidence reads existing records. Refreshing it does not refresh merchant payment-account verification, create purchases or activate anything. Normal paid-access verification still applies. Action links open the relevant settings; changes require their own explicit controls.</p>
    <SetupCheckEvidence state={state} />
  </Panel>;
}
