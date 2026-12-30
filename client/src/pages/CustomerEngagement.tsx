import { useCallback, useEffect, useRef, useState } from 'react';
import { Field, Notice, Panel } from '../components/UI';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { useBusinessDataRefresh } from '../lib/business-refresh';
import { createEngagementPublicApi, engagementCheckoutUrl, engagementMerchantApi, parseEngagementRoute } from '../lib/customer-engagement';
import type { EngagementPublic, EngagementResource, EngagementStatus, EngagementSurvey, EngagementVisit } from '../lib/customer-engagement';

/** Parent supplies owned bootstrap resources and mounts this behind the existing paid dashboard gate. */
export function CustomerEngagement({ storeId,csrf,api,resources }: { storeId:string;csrf:string;api:Requester;resources:EngagementResource[] }) {
  const [status,setStatus] = useState<EngagementStatus | null>(null), [error,setError] = useState(''), [message,setMessage] = useState(''), [busy,setBusy] = useState(false);
  const [selected,setSelected] = useState(''), [variant,setVariant] = useState(''), [design,setDesign] = useState(''), [experiment,setExperiment] = useState(''), [survey,setSurvey] = useState(''), [confirmed,setConfirmed] = useState(false), [revision,setRevision] = useState(0);
  const generation = useRef(0);
  const refreshStatus = useCallback(async () => {
    const version = ++generation.current;
    try {
      const value = await engagementMerchantApi(api, storeId, csrf).status();
      if (version === generation.current) { setStatus(value); setError(''); }
    } catch (err) {
      if (version === generation.current) setError(describeError(err));
    }
  }, [api, storeId, csrf]);
  useEffect(() => {
    const version = ++generation.current;
    setStatus(null);setError('');setMessage('');setBusy(false);setConfirmed(false);setSelected('');
    engagementMerchantApi(api,storeId,csrf).status().then(value => { if (version === generation.current) setStatus(value); }).catch(err => { if (version === generation.current) setError(describeError(err)); });
    return () => { generation.current++; };
  },[api,storeId,csrf,revision]);
  useBusinessDataRefresh(refreshStatus, { enabled: !!storeId, runOnMount: false, scopeKey: `engagement:${storeId}` });
  const choices = resources.filter(item => ['checkout-design','buy-link','survey','experiment'].includes(item.kind));
  const resource = choices.find(item => item.id === selected);
  async function mutate(unpublish = false) {
    if (!resource || !confirmed || busy) return;
    const version = generation.current;setBusy(true);setError('');setMessage('');
    try {
      const controller = engagementMerchantApi(api,storeId,csrf);
      if (unpublish) await controller.unpublish(resource.id);
      else await controller.publish(resource,resource.kind === 'buy-link' ? { variantId:variant,...(design?{designId:design}:{}),...(experiment?{experimentId:experiment}:{}),...(survey?{surveyId:survey}:{}) } : {});
      if (version !== generation.current) return;
      setMessage(unpublish ? 'Publication revoked. No payment or customer assignment was changed.' : 'Saved version explicitly published. Provider execution is still checked on each buy-link visit.');
      setStatus(await controller.status());setConfirmed(false);
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) setBusy(false); }
  }
  const select = (kind:string,value:string,setter:(next:string)=>void,label:string) => <Field label={label}><select value={value} onChange={event=>setter(event.target.value)}><option value="">None</option>{choices.filter(item=>item.kind===kind).map(item=><option key={item.id} value={item.id}>{item.title}</option>)}</select></Field>;
  return <Panel title="Customer engagement">
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    <p>Publish saved resources explicitly; saving or editing a draft never publishes it. Publish supported checkout designs and surveys first, then experiments, then product-specific buy links.</p>
    {status && <><p>{status.message}</p>{(!status.configured || !status.schemaReady) && <Notice error>Publication is unavailable until the engagement schema and dedicated customer capability configuration are installed.</Notice>}
      <Field label="Saved resource"><select value={selected} onChange={event=>{setSelected(event.target.value);setConfirmed(false);}}><option value="">Select an owned resource</option>{choices.map(item=><option key={item.id} value={item.id}>{item.title} · {item.kind} · version {item.version}</option>)}</select></Field>
      {resource?.kind==='buy-link' && <><Field label="Reviewed Shopify Variant GID"><input value={variant} onChange={event=>setVariant(event.target.value)} placeholder="gid://shopify/ProductVariant/…" autoComplete="off" /></Field>{select('checkout-design',design,value=>{setDesign(value);setExperiment('');},'Published design (optional)')}{select('experiment',experiment,value=>{setExperiment(value);setDesign('');},'Published experiment (optional)')}{select('survey',survey,setSurvey,'Published survey (optional)')}</>}
      <label><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)} /> I explicitly authorize publishing or revoking this owned saved version.</label>
      <div className="row wrap"><button className="button primary" disabled={!resource||!confirmed||busy||!status.configured||!status.schemaReady} onClick={()=>void mutate()}>Publish saved version</button><button className="button" disabled={!resource||!confirmed||busy||!status.configured||!status.schemaReady} onClick={()=>void mutate(true)}>Unpublish resource</button></div>
      <h3>Publication history</h3>{!status.publications.length ? <p>No resources have been published.</p> : <ul>{status.publications.map(pub=><li key={pub.id}>{pub.kind} · version {pub.version} · {pub.published?'Published snapshot (serving still revalidated)':'Revoked'} {pub.url && pub.published && <a href={pub.url} rel="noreferrer">Open customer resource</a>}</li>)}</ul>}
      <h3>Collected survey answers</h3>{!status.surveyAnswers.length?<p>No survey answers have been collected.</p>:<ul>{status.surveyAnswers.map(answer=><li key={`${answer.surveyId}:${answer.answerIndex}`}>{answer.surveyId} · option {answer.answerIndex+1}: {answer.responses} responses</li>)}</ul>}
      <h3>Recorded experiments</h3>{!status.experiments.length?<p>No consented assignments or verified outcomes have been recorded.</p>:<ul>{status.experiments.map(test=><li key={`${test.experimentId}:${test.variant}`}>{test.experimentId} · {test.variant}: {test.assignments} assignments, {test.convertedAssignments} converted assignments, {test.verifiedOrders} verified captures · {test.capturedGrossMinor} USD cents captured.</li>)}</ul>}
      <p className="fine-print">No native execution is externally verified by this source module. Captures are historical ledger events, not available funds, net revenue, guarantees or evidence of statistical significance.</p>
    </>}
  </Panel>;
}

/** Public mount only at /engage/link/:id and /engage/survey/:id. No merchant authentication bypass. */
export function CustomerEngagementPublic() {
  const route = parseEngagementRoute(window.location.pathname);
  const [resource,setResource] = useState<EngagementPublic | null>(null),[launch,setLaunch] = useState<EngagementVisit | null>(null),[consented,setConsented] = useState(false),[capability,setCapability] = useState(''),[busy,setBusy] = useState(false),[error,setError] = useState(''),[answer,setAnswer] = useState<number | null>(null),[recorded,setRecorded] = useState(false);
  const api = useRef(createEngagementPublicApi()).current;
  const storageKey = route ? `mulch-engagement:${route.id}` : '';
  useEffect(()=>{
    const controller = new AbortController();
    if (!route) {setError('This customer resource route is invalid.');return;}
    try {setCapability(sessionStorage.getItem(storageKey)||'');} catch { /* Secure HttpOnly cookie is the primary authority. */ }
    void api.read(route,controller.signal).then(setResource).catch(err=>{if(!controller.signal.aborted)setError(describeError(err));});
    return ()=>controller.abort();
  },[route?.id,api,storageKey]);
  async function accept() {
    if (!route||!consented||busy) return;
    setBusy(true);setError('');
    try {
      let nextCapability:string;
      if (route.family==='links') {
        const value = await api.visit(route,capability||undefined);
        if (!engagementCheckoutUrl(value.checkoutUrl,window.location.origin)) throw new Error('The Mulch checkout destination could not be verified. No native fallback is allowed.');
        nextCapability=value.capability;setLaunch(value);setRecorded(value.survey?.responseRecorded===true);
      } else {nextCapability=(await api.consent(route,capability||undefined)).capability;}
      if (typeof nextCapability !== 'string') throw new Error('Customer consent could not be verified.');
      setCapability(nextCapability);try {sessionStorage.setItem(storageKey,nextCapability);} catch { /* Cookie persists the assignment. */ }
    } catch (err) {setError(describeError(err));}
    finally {setBusy(false);}
  }
  const survey:EngagementSurvey | null = launch?.survey || (resource?.kind==='survey' && resource.question && resource.answers ? {id:resource.id,question:resource.question,answers:resource.answers,required:resource.required===true}:null);
  async function submitAnswer() {
    if (!survey||answer===null||busy||!capability||recorded) return;
    setBusy(true);setError('');
    try {await api.answer(survey.id,answer,capability);setRecorded(true);} catch(err){setError(describeError(err));} finally{setBusy(false);}
  }
  return <main className="shopper-main"><Panel title={resource?.title||'Customer engagement'}>
    {error && <Notice error>{error}</Notice>}
    <p>Only the merchant’s existing Mulch checkout is used. This page never loads Shop Pay or Shopify native checkout and never submits a payment.</p>
    <label><input type="checkbox" checked={consented} onChange={event=>setConsented(event.target.checked)} /> I consent to an anonymous seven-day capability for a stable checkout experiment assignment and optional survey answer collection. No personal details or free-text answers are collected here.</label>
    <button className="button primary" disabled={!resource||!consented||busy} onClick={()=>void accept()}>{route?.family==='links'?'Prepare Mulch checkout link':'Accept survey consent'}</button>
    {survey && capability && <section><h2>{survey.question}</h2>{survey.answers.map((option,index)=><label className="shopper-check" key={index}><input type="radio" name="engagement-answer" checked={answer===index} disabled={busy||recorded} onChange={()=>setAnswer(index)} />{option}</label>)}<button className="button" disabled={answer===null||busy||recorded} onClick={()=>void submitAnswer()}>Record selected answer</button>{recorded && <Notice>Your answer was recorded.</Notice>}<p className="fine-print">{survey.required?'The merchant requires one option answer for this link.':'Survey participation is optional.'} An answer does not authorize a payment.</p></section>}
    {launch && (!survey?.required||recorded) && <p><a className="button primary" href={engagementCheckoutUrl(launch.checkoutUrl,window.location.origin)||undefined} rel="noreferrer">Continue to existing Mulch checkout</a></p>}
    <p className="fine-print">Refreshing with the same capability never switches an assignment. Changed or revoked publications fail closed. Clearing cookies and stored capabilities loses anonymous continuity; we do not fingerprint customers.</p>
  </Panel></main>;
}
