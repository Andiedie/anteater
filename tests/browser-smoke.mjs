// Optional real-browser check: run the preview, then `node tests/browser-smoke.mjs`.
// Node 22+ and an installed Chrome; CHROME_BIN overrides the platform default.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const localEvidenceRange = process.argv[3]?.match(/^--local-evidence=(\d+):(\d+)$/);
const reportRange = process.argv[3]?.match(/^--reports-(en|zh)=(\d+):(\d+)$/);
let localEvidenceChecks = 0;
// Large evidence matrices use fresh Chrome processes so rapid history traversal
// cannot exhaust the browser's navigation-flood allowance for the main suite.
if (!process.argv[3]) {
  const html = await (await fetch(process.argv[2] || 'http://localhost:8765')).text();
  const catalog = JSON.parse(html.match(/<script type="application\/json" id="catalog-data">([\s\S]*?)<\/script>/)[1]);
  const releaseChild = spawn(process.execPath, [fileURLToPath(import.meta.url), process.argv[2] || 'http://localhost:8765', '--releases'], {stdio:['ignore','pipe','pipe']});
  let releaseStdout = '', releaseStderr = '';
  releaseChild.stdout.on('data', chunk => { releaseStdout += chunk; });
  releaseChild.stderr.on('data', chunk => { releaseStderr += chunk; });
  const [releaseCode] = await once(releaseChild, 'close');
  process.stdout.write(releaseStdout); process.stderr.write(releaseStderr);
  if (releaseCode !== 0) throw Error(`Release sort checks failed with exit ${releaseCode}`);
  const releaseLine = releaseStdout.split('\n').find(line => line.startsWith('RELEASE_SORT '));
  const releaseResults = releaseLine && JSON.parse(releaseLine.slice('RELEASE_SORT '.length));
  const modelCount = new Set(catalog.map(run => JSON.stringify([run.vendor,run.name]))).size;
  if (!releaseResults || releaseResults.length !== 4 || new Set(releaseResults.map(result=>`${result.width}/${result.scheme}`)).size !== 4 || releaseResults.some(result=>result.models!==modelCount || result.runs!==catalog.length || !Number.isInteger(result.checks) || result.checks<=0)) throw Error('Incomplete release-sort layout coverage');
  localEvidenceChecks += releaseResults.reduce((total,result)=>total+result.checks,0);
  const expected = catalog.filter(run => run.source?.kind === 'local').map(run => run.slug);
  const verified = [];
  for (let start = 0; start < expected.length; start += 20) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), process.argv[2] || 'http://localhost:8765', `--local-evidence=${start}:20`], {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'close');
    process.stdout.write(stdout); process.stderr.write(stderr);
    if (code !== 0) throw new Error(`Local evidence batch ${start} failed with exit ${code}`);
    const line = stdout.split('\n').find(line => line.startsWith('LOCAL_EVIDENCE '));
    if (!line) throw new Error(`Local evidence batch ${start} did not report coverage`);
    const result = JSON.parse(line.slice('LOCAL_EVIDENCE '.length));
    if (JSON.stringify(result.slugs) !== JSON.stringify(expected.slice(start, start + 20)) || result.total !== expected.length || !Number.isInteger(result.checks) || result.checks <= 0) throw new Error(`Incomplete local evidence batch ${start}`);
    verified.push(...result.slugs); localEvidenceChecks += result.checks;
  }
  if (JSON.stringify(verified) !== JSON.stringify(expected) || new Set(verified).size !== expected.length) throw new Error('Local evidence coverage is incomplete or duplicated');
  const expectedReports = catalog.filter(run => run.report).map(run => run.slug);
  for (const language of ['en', 'zh']) {
    const verifiedReports = [];
    for (let start = 0; start < expectedReports.length; start += 20) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), process.argv[2] || 'http://localhost:8765', `--reports-${language}=${start}:20`], {stdio: ['ignore', 'pipe', 'pipe']});
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const [code] = await once(child, 'close');
      process.stdout.write(stdout); process.stderr.write(stderr);
      if (code !== 0) throw new Error(`Report batch ${language}/${start} failed with exit ${code}`);
      const line = stdout.split('\n').find(line => line.startsWith('REPORT_EVIDENCE '));
      if (!line) throw new Error(`Report batch ${language}/${start} did not report coverage`);
      const result = JSON.parse(line.slice('REPORT_EVIDENCE '.length));
      if (JSON.stringify(result.slugs) !== JSON.stringify(expectedReports.slice(start, start + 20)) || result.total !== expectedReports.length || result.language !== language || !Number.isInteger(result.checks) || result.checks <= 0) throw new Error(`Incomplete report batch ${language}/${start}`);
      verifiedReports.push(...result.slugs); localEvidenceChecks += result.checks;
    }
    if (JSON.stringify(verifiedReports) !== JSON.stringify(expectedReports) || new Set(verifiedReports).size !== expectedReports.length) throw new Error(`Report coverage is incomplete or duplicated: ${language}`);
  }
}

const profile = await mkdtemp(join(tmpdir(), 'anteater-browser-'));
const binary = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const browser = spawn(binary, ['--headless=new', '--no-first-run', '--disable-background-networking',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, process.argv[2] || 'http://localhost:8765'], {stdio: 'ignore'});
let launchError, socket, nextId = 0;
const pending = new Map();
browser.on('error', error => { launchError = error; });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function pixelChanges(before, after) {
  const images = await Promise.all([before, after].map(async data => createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob())));
  const canvas = new OffscreenCanvas(images[0].width, images[0].height), context = canvas.getContext('2d');
  const pixels = images.map(image => { context.clearRect(0,0,canvas.width,canvas.height);context.drawImage(image,0,0);image.close();return context.getImageData(0,0,canvas.width,canvas.height).data; });
  let changed = 0;
  // Ignore tiny antialiasing differences, not displaced ground strokes.
  for (let i=0;i<pixels[0].length;i+=4) if ([0,1,2].some(channel => Math.abs(pixels[0][i+channel]-pixels[1][i+channel])>12)) changed++;
  return changed;
}

function priceLayoutIssues() {
  const issues=[],center=node=>{const r=node.getBoundingClientRect();return r.y+r.height/2;};
  for(const label of document.querySelectorAll('.price-assumption')) {
    if(!label.getClientRects().length) continue;
    const rect=label.getBoundingClientRect(),parent=label.parentElement.getBoundingClientRect();
    if(rect.width>parent.width+1||label.scrollWidth>label.clientWidth+1) issues.push({kind:'assumption-overflow',text:label.textContent});
    if(label.closest('.price-estimate,.price-tooltip,[hidden],[aria-hidden="true"]')) issues.push({kind:'assumption-placement',text:label.textContent});
  }
  for(const button of document.querySelectorAll('.price-warning')) {
    if(!button.getClientRects().length) continue;
    const value=button.closest('.price-estimate').querySelector('[data-price-value]');
    const delta=Math.abs(center(button)-center(value));
    if(delta>=.5) issues.push({kind:'price-marker',delta,amount:value.textContent});
  }
  for(const stats of document.querySelectorAll('.card:not([hidden]) .card-stats:not([hidden])')) {
    const values=[...stats.querySelectorAll('dd')];
    const centers=values.map(node=>center(node.querySelector('[data-price-value]')||node));
    if(Math.max(...centers)-Math.min(...centers)>=.5) issues.push({kind:'metric-row',slug:stats.closest('.card').dataset.slug,centers});
  }
  return issues;
}

async function priceConditionSmoke(language) {
  const checks = [];
  const assert = (value, name) => { if (!value) throw new Error(name); checks.push(name); };
  const waitFor = async (predicate, name) => { const start=performance.now();while(!predicate()){if(performance.now()-start>10000)throw Error(name);await new Promise(r=>setTimeout(r,30));} };
  await waitFor(() => document.querySelector('.card iframe.loaded'), 'price gallery ready');
  const catalog=JSON.parse(document.querySelector('#catalog-data').textContent);
  const key=run=>JSON.stringify([run.vendor,run.name]);
  const groups=[...new Set(catalog.map(key))].map(model=>catalog.filter(run=>key(run)===model));
  const defaultRuns=groups.map(group=>group.find(run=>run.outcome!=='no_artwork')||group[0]);
  const cardFor=name=>[...document.querySelectorAll('.card')].find(card=>JSON.parse(card.dataset.model)[1]===name);
  const set=(selector,value)=>{const node=document.querySelector(selector);node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));};
  const showRun=slug=>{const card=cardFor(catalog.find(run=>run.slug===slug).name);card.querySelector('[data-card-run="'+slug+'"]').click();card.querySelector('.preview').click();};
  const assertAssumption = (surface, run, lang, name, live = true) => {
    const labels = [...surface.querySelectorAll('.price-assumption')];
    const expected = run.price.amount_usd != null && run.price.estimate_kind === 'conditional_assumption';
    assert(labels.length === Number(expected), `${name} labels only conditional assumptions: ${run.slug} / ${lang}`);
    if (expected) {
      const label = labels[0];
      assert(label.textContent === run.price.assumption_label[lang] && !label.closest('.price-tooltip,[hidden],[aria-hidden="true"]') && (!live || label.checkVisibility()), `${name} visibly discloses the cache assumption: ${run.slug} / ${lang}`);
    }
  };
  const staticPage = new DOMParser().parseFromString(await (await fetch('./')).text(), 'text/html');
  for (const run of defaultRuns.filter(run => run.outcome !== 'no_artwork')) {
    const original = staticPage.querySelector(`[data-slug="${run.slug}"] .card-stats`);
    assertAssumption(original, run, 'en', 'initial static card', false);
  }
  for (const run of defaultRuns.filter(run => run.price.conditions?.length)) {
    const card = cardFor(run.name);
    card.querySelector(`[data-card-run="${run.slug}"]`).click();
    const original = staticPage.querySelector(`[data-slug="${run.slug}"] .price-tooltip`);
    assert(original && original.textContent === card.querySelector('.price-tooltip').textContent, `static and dynamic price conditions agree: ${run.slug}`);
  }
  const conditionalRuns = catalog.filter(run => run.price.amount_usd != null && run.price.conditions?.length);
  assert(conditionalRuns.some(run => run.price.model_id === 'deepseek-flash'), 'historical DeepSeek off-peak estimates are included');
  for (const lang of [language]) {
    set('#language', lang);
    for (const run of defaultRuns.filter(run => run.outcome !== 'no_artwork')) {
      const card = cardFor(run.name);
      card.querySelector(`[data-card-run="${run.slug}"]`).click();
      assertAssumption(card.querySelector('.card-stats'), run, lang, 'language-switched card');
    }
    for (const run of conditionalRuns) {
      const card = cardFor(run.name);
      card.querySelector(`[data-card-run="${run.slug}"]`).click();
      assert(Boolean(card.querySelector('[data-price] .price-warning')), `card price has a conditional marker: ${run.slug} / ${lang}`);
      assertAssumption(card.querySelector('.card-stats'), run, lang, 'level-switched card');
      assert(!card.querySelector('[data-price] .price-assumption'), `card value row stays free of assumption text: ${run.slug} / ${lang}`);
      const center = node => { const r=node.getBoundingClientRect();return r.y+r.height/2; };
      const priceValue=card.querySelector('[data-price-value]'),priceButton=card.querySelector('[data-price] .price-warning');
      assert(Math.abs(center(priceValue)-center(priceButton))<.5, `card price marker is vertically centered: ${run.slug} / ${lang}`);
      assert([...card.querySelectorAll('.card-stats dd')].every(node=>Math.abs(center(node)-center(priceValue))<.5), `all card metric values share the same row center: ${run.slug} / ${lang}`);
      showRun(run.slug);
      const warning = document.querySelector('#detail-info .price-warning');
      const tooltip = document.getElementById(warning.dataset.priceHint);
      assertAssumption(warning.closest('dd'), run, lang, 'detail price');
      assert(Math.abs(center(warning)-center(warning.closest('.price-estimate').querySelector('[data-price-value]')))<.5, `detail price marker is vertically centered: ${run.slug} / ${lang}`);
      warning.focus();
      assert(warning.getAttribute('aria-expanded') === 'true' && tooltip.matches(':popover-open') && warning.getAttribute('aria-describedby') === tooltip.id, `keyboard exposes the described price conditions: ${run.slug} / ${lang}`);
      const precise = value => new Intl.NumberFormat(lang === 'zh' ? 'zh-CN' : 'en-US', {minimumFractionDigits:3,maximumFractionDigits:8}).format(value);
      assert(tooltip.textContent.includes(precise(run.price.amount_usd)) && run.price.conditions.every(condition => tooltip.textContent.includes(condition.label[lang]) && tooltip.textContent.includes(condition.description[lang]) && condition.alternatives.every(alternative => tooltip.textContent.includes(alternative.label[lang]) && tooltip.textContent.includes(alternative.amount_usd == null ? (lang === 'zh' ? '未公布，无法估算' : 'Not announced; cannot estimate') : precise(alternative.amount_usd)))), `same-usage alternatives and unavailable rates are shown: ${run.slug} / ${lang}`);
      const overview = document.querySelector(`#level-summary [data-level-run="${run.slug}"]`).closest('tr');
      assert(Boolean(overview.querySelector('.price-warning')), `level overview price has a conditional marker: ${run.slug} / ${lang}`);
      warning.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true,cancelable:true}));
      assert(!tooltip.matches(':popover-open') && document.querySelector('#detail-dialog').open, `Escape dismisses price conditions and keeps the detail open: ${run.slug} / ${lang}`);
      document.querySelector('#level-overview').open=true;
      const overviewButton=overview.querySelector('.price-warning');
      assertAssumption(overviewButton.closest('td'), run, lang, 'expanded level overview');
      assert(Math.abs(center(overviewButton)-center(overviewButton.closest('.price-estimate').querySelector('[data-price-value]')))<.5, `overview price marker is vertically centered: ${run.slug} / ${lang}`);
      document.querySelector('#detail-dialog [data-close]').click();
      await waitFor(() => !document.querySelector('#detail-dialog').open, `conditional detail closes: ${run.slug} / ${lang}`);
      const ordinarySibling = catalog.find(item => key(item) === key(run) && item.outcome !== 'no_artwork' && item.price.estimate_kind !== 'conditional_assumption');
      if (run.price.estimate_kind === 'conditional_assumption' && ordinarySibling) {
        card.querySelector(`[data-card-run="${ordinarySibling.slug}"]`).click();
        assertAssumption(card.querySelector('.card-stats'), ordinarySibling, lang, 'switch back to ordinary level');
      }
    }
    const assumedRuns = conditionalRuns.filter(run => run.price.estimate_kind === 'conditional_assumption' && run.outcome !== 'no_artwork');
    assert(assumedRuns.length > 0, 'cache-assumption estimates are included');
    const ordinary = catalog.find(run => run.outcome !== 'no_artwork' && run.price.amount_usd != null && run.price.estimate_kind !== 'conditional_assumption');
    for (let index = 0; index < assumedRuns.length; index += 3) {
      document.querySelector('#clear-selection').click();
      const pair = [...assumedRuns.slice(index, index + 3), ordinary];
      for (const run of pair) {
        const card = cardFor(run.name);
        card.querySelector(`[data-card-run="${run.slug}"]`).click();
        const box = card.querySelector('[data-compare]');
        box.checked = true; box.dispatchEvent(new Event('change', {bubbles:true}));
      }
      document.querySelector('#open-compare').click();
      const cells = [...document.querySelectorAll('.compare-table tr')].find(row => row.querySelector('[data-price-value]')).querySelectorAll('td');
      pair.forEach((run, column) => assertAssumption(cells[column], run, lang, 'comparison price'));
      document.querySelector('#compare-dialog [data-close]').click();
      await waitFor(() => !document.querySelector('#compare-dialog').open, 'assumption comparison closes');
    }
    document.querySelector('#clear-selection').click();
  }
  set('#language', 'en');
  for (const run of catalog.filter(run => run.price.amount_usd == null)) {
    showRun(run.slug);
    assert(!document.querySelector('#detail-info .price-warning'), `unknown estimate has no conditional marker: ${run.slug}`);
    assert(!document.querySelector('#detail-info .price-assumption'), `unknown estimate has no assumption label: ${run.slug}`);
    document.querySelector('#detail-dialog [data-close]').click();
    await waitFor(() => !document.querySelector('#detail-dialog').open, `unknown-price detail closes: ${run.slug}`);
  }
  assert(new Set([...document.querySelectorAll('.price-tooltip')].map(node => node.id)).size === document.querySelectorAll('.price-tooltip').length, 'all price tooltip IDs are unique');
  document.querySelector('#clear-filters').click();
  const openHint = async selector => {
    await new Promise(resolve => requestAnimationFrame(resolve));
    const button = document.querySelector(selector);
    button.focus();
    await waitFor(() => button.getAttribute('aria-expanded') === 'true' && document.querySelector('.price-tooltip:popover-open'), 'cleanup fixture opens its price hint');
    return button;
  };
  const cleaned = async (button, name) => {
    await waitFor(() => button.getAttribute('aria-expanded') === 'false' && !document.querySelector('.price-tooltip:popover-open'), name);
    assert(true, name);
  };
  const hy4 = cardFor('Hy4');
  hy4.querySelector('[data-card-run="hy4-high"]').click();
  const marker = '[data-slug="hy4-high"] [data-price] .price-warning';
  let previous = await openHint(marker);
  set('#language', language === 'zh' ? 'en' : 'zh');
  await cleaned(previous, 'language replacement clears the old price hint and expanded state');
  previous = await openHint(marker);
  hy4.querySelector('[data-card-run="hy4-off"]').click();
  await cleaned(previous, 'level replacement clears the removed price hint and expanded state');
  hy4.querySelector('[data-card-run="hy4-high"]').click();
  previous = await openHint(marker);
  const search = document.querySelector('#search');
  search.value = 'no-matching-model-for-price-cleanup';
  search.dispatchEvent(new Event('input', {bubbles:true}));
  await waitFor(() => hy4.hidden, 'cleanup fixture hides the filtered card');
  await cleaned(previous, 'filtering out the card clears its price hint and expanded state');
  document.querySelector('#clear-filters').click();
  showRun('hy4-high');
  previous = await openHint('#detail-info .price-warning');
  document.querySelector('#detail-dialog [data-close]').click();
  await waitFor(() => !document.querySelector('#detail-dialog').open, 'cleanup fixture closes the detail');
  await cleaned(previous, 'closing the detail clears its price hint and expanded state');
  set('#language', language);
  document.querySelector('#clear-filters').click();
  return checks;
}

async function localEvidenceSmoke(start, count) {
  const checks = [];
  const assert = (value, name) => { if (!value) throw new Error(name); checks.push(name); };
  const waitFor = async (predicate, name) => {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start > 30000) throw new Error(`Timed out: ${name}`);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  await waitFor(() => document.querySelector('.card iframe.loaded'), 'initial artwork');
  const catalog = JSON.parse(document.querySelector('#catalog-data').textContent);
  const cardFor = name => [...document.querySelectorAll('.card')].find(card => JSON.parse(card.dataset.model)[1] === name);
  const showRun = slug => {
    const card = cardFor(catalog.find(run => run.slug === slug).name);
    card.querySelector('[data-card-run="'+slug+'"]').click(); card.querySelector('.preview').click();
  };
  const set = (selector, value, event = 'change') => {
    const node = document.querySelector(selector);
    node.value = value; node.dispatchEvent(new Event(event, {bubbles: true}));
  };
  const localRuns = catalog.filter(run => run.source?.kind === 'local');
  if (!Number.isInteger(start) || start < 0 || start >= localRuns.length || !Number.isInteger(count) || count <= 0 || count > 20) throw new Error('Invalid local evidence range');
  const selected = localRuns.slice(start, start + count);
  set('#language', 'en');
  document.querySelector('#clear-filters').click();
  for (const run of selected) {
    showRun(run.slug);
    if (run.outcome !== 'no_artwork') await waitFor(() => document.querySelector('#detail-preview iframe.loaded'), `local artwork loads: ${run.slug}`);
    const links = [...document.querySelectorAll('#detail-info .source-links a')];
    assert([run.source.share_url, run.source.snapshot_url].every(url => links.some(link => link.href === new URL(url, location.href).href)) && links.every(link => link.origin === location.origin), `local evidence links stay local: ${run.slug}`);
    const snapshot = await (await fetch(run.source.snapshot_url)).json();
    assert(snapshot.header.id === run.source.session_id, `local snapshot matches session: ${run.slug}`);
    if (run.price?.basis === 'official') {
      const info = document.querySelector('#detail-info');
      assert(info.textContent.includes('Cost estimate · USD') && info.textContent.includes('≈$') && [...info.querySelectorAll('.price-notes a')].some(a => a.href === run.price.source_url), `official estimate and vendor source: ${run.slug}`);
      assert(info.textContent.includes(run.price.rate_note.en), `official rate conditions: ${run.slug}`);
      if (run.price.cache_write_ttl_seconds === 300) assert(info.textContent.includes('Cache write (5 min)'), 'resolved five-minute cache price');
      set('#language', 'zh');
      assert(info.textContent.includes('价格估算 · USD') && !info.textContent.includes('官方价格估算') && info.textContent.includes(run.price.rate_note.zh), `Chinese official estimate: ${run.slug}`);
      set('#language', 'en');
    }
    if (run.response_model_ids) assert(document.querySelector('#detail-info').textContent.includes(run.response_model_ids.join(', ')), 'legacy response alias is distinct from the requested model ID');
    if (run.outcome === 'no_artwork') assert(!document.querySelector('#detail-preview iframe,#detail-info [download],#detail-info .metric-highlights'), `local failure has no invented artwork or metrics: ${run.slug}`);
    document.querySelector('#detail-dialog [data-close]').click();
    await waitFor(() => !document.querySelector('#detail-dialog').open, `local record closes: ${run.slug}`);
  }
  return {checks: checks.length, slugs: selected.map(run => run.slug), total: localRuns.length};
}

async function reportSmoke(language, start, count) {
  const checks = [];
  const assert = (value, name) => { if (!value) throw new Error(name); checks.push(name); };
  const waitFor = async (predicate, name) => {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start > 30000) throw new Error(`Timed out: ${name}`);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  await waitFor(() => document.querySelector('.card iframe.loaded'), 'initial artwork');
  const catalog = JSON.parse(document.querySelector('#catalog-data').textContent);
  const cardFor = name => [...document.querySelectorAll('.card')].find(card => JSON.parse(card.dataset.model)[1] === name);
  const showRun = slug => {
    const card = cardFor(catalog.find(run => run.slug === slug).name);
    card.querySelector('[data-card-run="'+slug+'"]').click(); card.querySelector('.preview').click();
  };
  const set = (selector, value, event = 'change') => {
    const node = document.querySelector(selector);
    node.value = value; node.dispatchEvent(new Event(event, {bubbles: true}));
  };
  const reportRuns = catalog.filter(run => run.report);
  if (!['en','zh'].includes(language) || !Number.isInteger(start) || start < 0 || start >= reportRuns.length || !Number.isInteger(count) || count <= 0 || count > 20) throw new Error('Invalid report range');
  const selected = reportRuns.slice(start, start + count);
  for (const lang of [language]) {
    set('#language', lang);
    for (const run of selected) {
      showRun(run.slug);
      const report = document.querySelector('#detail-info .run-report');
      assert(report && report.dataset.reportKind === run.report.kind, `shared report is rendered for ${run.slug} / ${lang}`);
      const labels = [...report.querySelectorAll('.case-facts dt')].map(el => el.textContent);
      const expected = run.report.facts.map(fact => fact.label[lang]);
      if (run.outcome === 'no_artwork') expected.push(lang === 'zh' ? '价格估算 · USD' : 'Cost estimate · USD');
      assert(JSON.stringify(labels) === JSON.stringify(expected), `consistent report fields for ${run.slug} / ${lang}`);
      assert(report.querySelector('.report-summary').textContent === run.report.summary[lang], `shared summary for ${run.slug} / ${lang}`);
      assert(!/Includes errors \/ retries|包含错误或重试/.test(document.querySelector('#detail-info').textContent), `error types are explicit for ${run.slug} / ${lang}`);
      if (run.report.notes.length) assert(report.querySelector('.report-notes summary').textContent === (lang === 'zh' ? '补充说明' : 'Additional notes'), `special evidence stays in additional notes for ${run.slug} / ${lang}`);
      if (run.outcome === 'no_artwork') {
        const html = await (await fetch(`./cases/${run.slug}/`)).text();
        const standalone = new DOMParser().parseFromString(html, 'text/html').querySelector(`.case-copy[lang="${lang}"] .run-report`);
        const reportCopy = node => [...node.querySelectorAll('.report-summary,.case-facts dt,.case-facts dd,.report-explanation,.report-notes summary,.report-notes p,.case-limitation')].map(el => el.textContent.replace(/\s+/g, ' ').trim());
        assert(standalone && JSON.stringify(reportCopy(standalone)) === JSON.stringify(reportCopy(report)), `standalone and inline reports agree for ${run.slug} / ${lang}`);
      } else await waitFor(() => document.querySelector('#detail-preview iframe.loaded'), `reported artwork loads: ${run.slug} / ${lang}`);
      document.querySelector('#detail-dialog [data-close]').click();
      await waitFor(() => !document.querySelector('#detail-dialog').open, `report closes: ${run.slug} / ${lang}`);
    }
  }
  return {checks: checks.length, slugs: selected.map(run => run.slug), total: reportRuns.length, language};
}

async function releaseSortSmoke() {
  const checks = [], assert = (value, name) => { if (!value) throw Error(name); checks.push(name); };
  const catalog = JSON.parse(document.querySelector('#catalog-data').textContent);
  const key = run => JSON.stringify([run.vendor, run.name]);
  const groups = [...new Set(catalog.map(key))].map(model => catalog.filter(run => key(run) === model));
  const cards = () => [...document.querySelectorAll('.card:not([hidden])')];
  const set = (selector, value, type = 'change') => { const node = document.querySelector(selector); node.value = value; node.dispatchEvent(new Event(type, {bubbles:true})); };
  // The expected sequence comes from the complete catalog, with no model/date constants.
  const scalar = (a, b) => { const aa=Array.from(a, c=>c.codePointAt(0)),bb=Array.from(b,c=>c.codePointAt(0));for(let i=0;i<Math.min(aa.length,bb.length);i++)if(aa[i]!==bb[i])return aa[i]-bb[i];return aa.length-bb.length; };
  const expected = [...groups].sort((a, b) => scalar(b[0].model_release_date || '', a[0].model_release_date || '') || scalar(a[0].vendor,b[0].vendor) || scalar(a[0].name,b[0].name)).map(group => key(group[0]));
  const ordered = () => { const actual=cards().map(card=>card.dataset.model);return actual.every((model,index)=>!index||expected.indexOf(actual[index-1])<expected.indexOf(model)); };
  const staticPage = new DOMParser().parseFromString(await (await fetch('./')).text(), 'text/html');
  assert(JSON.stringify([...staticPage.querySelectorAll('.card')].map(card=>card.dataset.model)) === JSON.stringify(expected), 'initial static cards cover every model in official release order');
  assert(JSON.stringify(cards().map(card=>card.dataset.model)) === JSON.stringify(expected), 'dynamic initial order matches every static card');
  for (const group of groups) {
    assert(new Set(group.map(run=>run.model_release_date)).size===1 && group.every(run=>Object.hasOwn(run,'model_release_date') && run.model_release?.date_basis === (run.model_release_date ? 'official_release' : 'unknown')), `release identity is independent of run dates and reasoning: ${key(group[0])}`);
    const latest = [...group].sort((a,b)=>Date.parse(b.date)-Date.parse(a.date));
    const selected = latest.find(run=>run.outcome!=='no_artwork') || latest[0];
    const card = cards().find(card=>card.dataset.model===key(group[0]));
    assert(card.dataset.slug===selected.slug, `latest recorded artwork remains the default: ${key(group[0])}`);
    for (const run of group) card.querySelector(`[data-card-run="${run.slug}"]`).click();
    set('#sort','newest');
    assert(ordered(), `level selection cannot change release ordering: ${key(group[0])}`);
  }
  for (const lang of ['zh','en']) {
    set('#language',lang);
    assert(ordered() && document.querySelector('#sort option[value="newest"]').textContent === (lang==='zh' ? '模型发布：从新到旧' : 'Model release: newest first'), `release label and order survive language switching: ${lang}`);
  }
  for (const maker of new Set(catalog.map(run=>run.vendor))) {
    [...document.querySelectorAll('[data-vendor]')].find(button=>button.dataset.vendor===maker).click();
    assert(cards().every(card=>JSON.parse(card.dataset.model)[0]===maker) && ordered(), `maker filter keeps release order: ${maker}`);
  }
  document.querySelector('#clear-filters').click();
  for (const level of new Set(catalog.flatMap(run=>run.reasoning))) {
    set('#reasoning',level);
    assert(cards().length === groups.filter(group=>group.some(run=>run.reasoning.includes(level))).length && ordered(), `reasoning filter keeps release order: ${level}`);
  }
  document.querySelector('#clear-filters').click();
  const query = groups.find(group=>group.length>1)?.[0].vendor || catalog[0].vendor;
  set('#search',query,'input'); set('#sort','newest');
  assert(cards().length>0 && ordered() && new URLSearchParams(location.search).get('sort')==='newest', 'explicit release ordering survives search and legacy sort=newest URL');
  set('#sort','relevance'); set('#search','','input');
  assert(document.querySelector('#sort').value==='newest' && cards().length===groups.length && ordered(), 'clearing relevance search restores release order');
  set('#search',query,'input'); document.querySelector('#clear-filters').click();
  assert(cards().length===groups.length && ordered(), 'clear filters restores complete release order');
  for (const metric of ['cost','time','tokens','tps']) {
    set('#sort',metric);
    const values=cards().map(card=>catalog.find(run=>run.slug===card.dataset.slug)).map(run=>metric==='cost'?run.price?.amount_usd:metric==='tokens'?run.metrics?.tokens.totalTokens:run.metrics?.[metric==='time'?'duration_seconds':'average_tps']);
    assert(values.every((value,index)=>!index || (value==null ? true : values[index-1]!=null && (metric==='tps'?values[index-1]>=value:values[index-1]<=value))), `manual ${metric} sort uses the currently displayed run, unknown last`);
  }
  set('#sort','newest');
  assert(ordered(), 'metric sort returns to release order');
  assert(document.documentElement.scrollWidth<=innerWidth, 'release sort control fits the viewport');
  return {checks:checks.length,models:groups.length,runs:catalog.length,known:groups.filter(group=>group[0].model_release_date).length};
}

async function smoke() {
  const checks = [];
  const assert = (value, name) => { if (!value) throw new Error(name); checks.push(name); };
  const waitFor = async (predicate, name) => {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start > 30000) throw new Error(`Timed out: ${name}`);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  await waitFor(() => document.querySelector('.card iframe.loaded'), 'initial artwork');
  assert(document.documentElement.lang === 'en-US' && document.querySelector('#language').value === 'auto', 'automatic English language');
  assert(document.querySelector('.card iframe.loaded').contentDocument.documentElement.animationsPaused(), 'artwork is still by default');
  assert(!document.querySelector('.preview-action') && [...document.querySelectorAll('.preview')].every(stage => !/View performance|查看作品/.test(stage.textContent)), 'no hover label obstructs artwork');
  const catalog = JSON.parse(document.querySelector('#catalog-data').textContent);
  const visible = () => [...document.querySelectorAll('.card:not([hidden])')];
  const key = run => JSON.stringify([run.vendor, run.name]);
  const cardFor = name => [...document.querySelectorAll('.card')].find(card => JSON.parse(card.dataset.model)[1] === name);
  const showRun = slug => {
    const card = cardFor(catalog.find(run => run.slug === slug).name);
    card.querySelector('[data-card-run="'+slug+'"]').click(); card.querySelector('.preview').click();
  };
  const groups = [...new Set(catalog.map(key))].map(model => catalog.filter(run => key(run) === model));
  const defaultRuns = groups.map(group => group.find(run => run.outcome !== 'no_artwork') || group[0]);
  assert(document.querySelectorAll('.card').length === defaultRuns.length && defaultRuns.length < catalog.length, 'one card per model, not per run');
  assert([...document.querySelectorAll('.card')].every(card => card.querySelectorAll('.level-link').length === catalog.filter(run => key(run) === card.dataset.model).length), 'every recorded level remains reachable on its model card');
  const set = (selector, value, event = 'change') => {
    const node = document.querySelector(selector);
    node.value = value; node.dispatchEvent(new Event(event, {bubbles: true}));
  };
  assert(!document.querySelector('.site-header a[href="#the-prompt"]') && document.querySelector('.github-link svg') && document.querySelector('.github-link').getAttribute('aria-label') === 'GitHub', 'header drops prompt shortcut and exposes an accessible GitHub logo');
  assert([...document.querySelectorAll('.language-control,.filter-selects > label')].every(label => getComputedStyle(label,'::after').right === '14px' && parseFloat(getComputedStyle(label.querySelector('select')).paddingRight) >= 34), 'select arrows have reserved space away from text and border');
  const hy4 = cardFor('Hy4');
  assert(hy4 && cardFor('Hunyuan 4 Preview') && !cardFor('Hunyuan 4'), 'official Hy4 name stays separate from the historical Preview');
  assert([...hy4.querySelectorAll('.effort')].map(chip => chip.dataset.level).join(',') === 'off,high', 'Hy4 has exactly the two recorded levels');
  for (const level of ['off', 'high']) {
    const run = catalog.find(run => run.slug === 'hy4-' + level);
    hy4.querySelector('[data-card-run="'+run.slug+'"]').click();
    assert(run.price.basis === 'official' && run.price.checked_at === '2026-12-03' && hy4.querySelector('[data-price-value]').textContent === '≈$' + run.price.amount_usd.toFixed(3), `Hy4 ${level} displays its official estimate`);
    assert(run.price.rates_per_million.input === .417 && run.price.rates_per_million.output === 1.2505 && run.price.rates_per_million.cacheRead === .021 && run.price.rate_note.en.includes('2026-12-31 23:59:59'), `Hy4 ${level} retains the discount deadline and cached-input quote`);
  }
  const terra = cardFor('GPT-6.1 Terra'), terraLevels = ['low','medium','high','xhigh','max'];
  assert(terra && [...terra.querySelectorAll('.effort')].map(chip => chip.dataset.level).join(',') === terraLevels.join(','), 'Terra keeps only the five supported levels on one card');
  assert(!document.querySelector('#reasoning option[value="ultra"]') && !catalog.some(run => run.reasoning.includes('ultra')), 'removed ultra has no filter or catalog record');
  for (const level of terraLevels) {
    const slug = 'gpt-6.1-terra-' + level, run = catalog.find(run => run.slug === slug);
    terra.querySelector('[data-card-run="'+slug+'"]').click();
    assert(run.price.basis === 'official' && run.price.amount_usd > 0 && terra.querySelector('[data-price]').textContent === '≈$' + run.price.amount_usd.toFixed(3), `Terra ${level} displays its official estimate`);
  }
  showRun('gpt-6.1-terra-max');
  assert(document.querySelector('#next-run').disabled && [...document.querySelectorAll('#detail-levels .effort')].map(chip => chip.dataset.level).join(',') === terraLevels.join(','), 'Terra max is the final tier');
  document.querySelector('#previous-run').click();
  assert(new URLSearchParams(location.search).get('run') === 'gpt-6.1-terra-xhigh', 'previous from max opens xhigh');
  document.querySelector('#detail-dialog [data-close]').click();
  await waitFor(() => !document.querySelector('#detail-dialog').open, 'Terra detail closes');
  document.querySelector('#clear-filters').click();
  const flash = cardFor('MiMo V2.6 Flash'), flashPosition = [...document.querySelector('#gallery').children].indexOf(flash), pageUrl = location.href;
  flash.scrollIntoView({block: 'center'});
  flash.querySelector('[data-card-run="mimo-v2.6-flash-off"]').click();
  await waitFor(() => flash.querySelector('iframe.loaded'), 'in-card off artwork');
  assert(!document.querySelector('dialog[open]') && location.href === pageUrl && flash.dataset.slug === 'mimo-v2.6-flash-off' && [...document.querySelector('#gallery').children].indexOf(flash) === flashPosition, 'level button switches artwork in place without opening details or changing URL');
  const off = catalog.find(run => run.slug === flash.dataset.slug), offButton = flash.querySelector('[aria-pressed="true"]');
  assert(flash.querySelector('[data-output]').textContent === new Intl.NumberFormat('en-US').format(off.metrics.tokens.output) && flash.querySelector('[data-compare]').dataset.compare === off.slug && flash.querySelector('h2 a').search === '?run='+off.slug && offButton.getAttribute('aria-label').includes('MiMo V2.6 Flash, off'), 'card metrics, accessible level, exact links and comparison follow selected level');
  assert(getComputedStyle(offButton).borderWidth === '0px' && getComputedStyle(offButton.querySelector('.effort')).textDecorationLine === 'none' && getComputedStyle(offButton.querySelector('.effort')).fontWeight === '600', 'selected level uses one filled label, not double borders and underline');
  const offFrame = flash.querySelector('iframe');
  set('#language','zh');
  assert(flash.dataset.slug === off.slug && flash.querySelector('iframe') === offFrame && [...document.querySelector('#gallery').children].indexOf(flash) === flashPosition, 'language switch preserves selected card level, frame and position'); set('#language','en');
  set('#sort','cost');
  assert(flash.dataset.slug === off.slug && flash.querySelector('iframe') === offFrame, 'sort preserves chosen card record');
  flash.querySelector('[data-compare]').checked = true; flash.querySelector('[data-compare]').dispatchEvent(new Event('change',{bubbles:true}));
  flash.querySelector('[data-card-run="mimo-v2.6-flash-high"]').click();
  assert(!flash.querySelector('[data-compare]').checked && document.querySelector('.tray-item').textContent.includes('off') && flash.querySelector('[data-card-run="mimo-v2.6-flash-off"]').classList.contains('in-comparison'), 'level switch preserves comparison of the previously selected exact run');
  document.querySelector('#clear-selection').click();
  const sonnetCard = cardFor('Claude Sonnet 5.5');
  sonnetCard.querySelector('[data-card-run="claude-sonnet-5.5-max"]').click();
  assert(!document.querySelector('dialog[open]') && !sonnetCard.querySelector('iframe') && sonnetCard.querySelector('.card-stats').hidden && sonnetCard.querySelector('[data-compare]').disabled && sonnetCard.querySelector('.preview').textContent.includes('Output truncated') && !/No SVG|truncated|failure/i.test(sonnetCard.querySelector('.model-levels').textContent + sonnetCard.querySelector('[aria-pressed="true"]').getAttribute('aria-label')), 'failed preview explains the result while level buttons stay neutral, without invented artwork or metrics');
  set('#language','zh');assert(sonnetCard.dataset.slug === 'claude-sonnet-5.5-max' && sonnetCard.querySelector('.preview').textContent.includes('输出被截断'), 'failure preview translates without resetting level');set('#language','en');
  sonnetCard.querySelector('[data-card-run="claude-sonnet-5.5-low"]').click();
  assert(sonnetCard.querySelector('iframe') && !sonnetCard.querySelector('.card-stats').hidden && !sonnetCard.querySelector('[data-compare]').disabled, 'card can return from failed level to delivered artwork');
  set('#reasoning','low'); flash.querySelector('[data-card-run="mimo-v2.6-flash-off"]').click();
  assert(document.querySelector('#reasoning').value === 'all' && !new URLSearchParams(location.search).has('reasoning') && flash.dataset.slug === 'mimo-v2.6-flash-off', 'local choice clears conflicting global effort filter instead of lying about active filter');
  document.querySelector('#clear-filters').click();
  assert(flash.dataset.slug === defaultRuns.find(run => run.name === 'MiMo V2.6 Flash').slug, 'clear filters restores default card levels');
  assert(performance.getEntriesByType('resource').some(resource => resource.name.endsWith('/assets/fuse/fuse.min.mjs')), 'local Fuse module loaded');
  const failures = catalog.filter(run => run.outcome === 'no_artwork');
  assert(document.querySelectorAll('.failure-card').length === defaultRuns.filter(run => run.outcome === 'no_artwork').length, 'failed levels do not duplicate model cards or replace default artwork');
  assert(failures.every(run => document.querySelector(`[data-card-run="${run.slug}"]`)) && !document.querySelector('.card .level-status'), 'all result levels remain reachable without failure badges in the list');
  assert(document.querySelector('#summary-count').textContent === `${defaultRuns.length} models · ${catalog.length} runs`, 'list summary shows models and records only');
  const costLabels = [...document.querySelectorAll('.card [data-price-label]')];
  assert(costLabels.length === defaultRuns.length && costLabels.every(label => label.querySelectorAll(':scope > [data-i18n="Cost estimate · USD"]').length === 1 && label.querySelector(':scope > [data-i18n="Cost estimate · USD"]').textContent === 'Cost estimate · USD'), 'one cost label for every model, including unavailable estimates');
  assert(catalog.every(run => ['official', 'unknown'].includes(run.price.basis)), 'all prices use the official snapshot without recorded or aggregator fallbacks');
  set('#language', 'en');
  document.querySelector('#clear-filters').click();
  const unpriced = catalog.find(run => run.price.amount_usd == null && run.metrics?.cost_usd > 0);
  if (unpriced) {
    showRun(unpriced.slug);
    const label = [...document.querySelectorAll('#detail-info .metric-highlights dt')].find(node => node.textContent === 'Cost estimate · USD');
    assert(label.nextElementSibling.textContent === 'Estimate unavailable', 'missing official quote does not fall back to a positive Pi estimate');
    document.querySelector('#detail-dialog [data-close]').click();
    await waitFor(() => !document.querySelector('#detail-dialog').open, 'unpriced detail closes');
  }
  const select = slug => {
    set('#reasoning', catalog.find(run => run.slug === slug).reasoning[0]);
    const checkbox = document.querySelector(`[data-compare="${slug}"]`);
    checkbox.checked = true; checkbox.dispatchEvent(new Event('change', {bubbles: true}));
  };
  select('gpt-6-astra-max'); select('claude-sonnet-5.5-xhigh');
  const center = node => { const rect=node.getBoundingClientRect();return rect.y+rect.height/2; };
  assert(Math.abs(center(document.querySelector('.tray-items'))-center(document.querySelector('.tray-actions')))<1, 'comparison actions vertically align with selected artwork row');
  document.querySelector('#clear-selection').click(); set('#reasoning', 'all');
  document.querySelector('[data-vendor="Anthropic"]').click();
  assert(visible().length === defaultRuns.filter(run => run.vendor === 'Anthropic').length, 'Anthropic groups all levels including failed tests');
  set('#reasoning', 'max');
  const maxFailures = failures.filter(run => run.vendor === 'Anthropic' && run.reasoning.includes('max'));
  assert(visible().length === catalog.filter(run => run.vendor === 'Anthropic' && run.reasoning.includes('max')).length && visible().filter(card => card.classList.contains('failure-card')).length === maxFailures.length, 'Anthropic max filter keeps successes and failures');
  assert(maxFailures.every(run => { const card=document.querySelector('[data-slug="'+run.slug+'"]'); return !card.querySelector('iframe') && card.querySelector('.card-stats').hidden && card.querySelector('[data-compare]').disabled; }), 'filtered failures have no artwork, invented metrics or active comparison');
  set('#language', 'zh'); assert(visible().filter(card => card.classList.contains('failure-card')).every(card => card.querySelector('.preview').textContent.includes('未交付 SVG')), 'filtered failure previews translate'); set('#language', 'en');
  set('#search', 'claude opus', 'input');
  const opusFailures = maxFailures.filter(run => run.name.toLowerCase().includes('claude opus')).map(run => run.slug).sort();
  assert(opusFailures.includes('claude-opus-5.5-max') && opusFailures.includes('claude-opus-5.6-max') && JSON.stringify(visible().map(card => card.dataset.slug).sort()) === JSON.stringify(opusFailures), 'failed model remains searchable');
  document.querySelector('#clear-filters').click();
  const gpt6 = defaultRuns.filter(run => run.name.startsWith('GPT-6')).map(run => run.slug);
  for (const query of ['gpt6', 'g pt6', 'g p t 6', 'GPT-6', 'GPT 6', 'gpt_6', 'ＧＰＴ６']) {
    set('#search', query, 'input');
    assert(gpt6.every(slug => visible().some(card => card.dataset.slug === slug)) && visible().slice(0, gpt6.length).every(card => gpt6.includes(card.dataset.slug)), `separator-insensitive search: ${query}`);
  }
  for (const query of ['gptt6', 'gp6']) {
    set('#search', query, 'input');
    assert(gpt6.every(slug => visible().some(card => card.dataset.slug === slug)) && visible().slice(0, gpt6.length).every(card => gpt6.includes(card.dataset.slug)), `typo-tolerant search: ${query}`);
  }
  for (const [query, maker] of [['gemni', 'Google'], ['deepsek', 'DeepSeek'], ['MÍMO', 'Xiaomi']]) {
    set('#search', query, 'input');
    const expected = defaultRuns.filter(run => run.vendor === maker).map(run => run.slug);
    assert(visible().length === expected.length && visible().every(card => expected.includes(card.dataset.slug)), `maker typo or accent: ${query}`);
  }
  set('#search', 'gpt61', 'input');
  assert(visible()[0].dataset.slug.startsWith('gpt-6.1-'), 'exact version ranks before fuzzy alternatives');
  set('#search', '  luna OpenAI  GPT6 ', 'input');
  const luna = defaultRuns.filter(run => run.name === 'GPT-6 Luna');
  assert(visible().slice(0, luna.length).every(card => luna.some(run => run.slug === card.dataset.slug)), 'multiple search keywords in any order');
  set('#search', 'openai sol gp6', 'input');
  const sol = defaultRuns.filter(run => run.name.startsWith('GPT-6') && run.name.endsWith('Sol'));
  assert(sol.every(run => visible().some(card => card.dataset.slug === run.slug)) && visible().slice(0, sol.length).every(card => sol.some(run => run.slug === card.dataset.slug)), 'typos in multi-keyword query');
  set('#search', 'deep seek', 'input');
  assert(visible().length === defaultRuns.filter(run => run.vendor === 'DeepSeek').length && visible().every(card => card.dataset.slug.startsWith('deepseek-')), 'maker search ignores spaces');
  set('#search', 'g pt6', 'input');
  const searchOrder = visible().map(card => card.dataset.slug).join(',');
  set('#language', 'zh');
  assert(visible().map(card => card.dataset.slug).join(',') === searchOrder && document.querySelector('#search').value === 'g pt6' && document.querySelector('#sort [value="relevance"]').textContent === '最相关优先', 'language switch preserves fuzzy search');
  set('#language', 'en');
  set('#search', 'gpt6', 'input');
  assert(document.querySelector('#sort').value === 'relevance', 'search defaults to relevance');
  set('#sort', 'cost');
  set('#search', 'gptt6', 'input');
  const prices = visible().map(card => { const run = catalog.find(run => run.slug === card.dataset.slug); return run.price?.amount_usd; }).filter(value => value != null);
  assert(document.querySelector('#sort').value === 'cost' && prices.every((value, index) => !index || value >= prices[index - 1]), 'explicit cost sort survives fuzzy input');
  set('#sort', 'newest');
  set('#search', 'g pt6', 'input');
  const releaseRank = new Map(defaultRuns.map((run,index)=>[key(run),index]));
  assert(document.querySelector('#sort').value === 'newest' && new URLSearchParams(location.search).get('sort') === 'newest' && visible().every((card, index, list) => !index || releaseRank.get(list[index-1].dataset.model)<releaseRank.get(card.dataset.model)), 'explicit model-release sort survives fuzzy input');
  const url = new URL(location.href);
  url.searchParams.set('q', 'gpt6'); history.replaceState(null, '', url); dispatchEvent(new PopStateEvent('popstate'));
  assert(document.querySelector('#search').value === 'gpt6' && gpt6.every(slug => visible().some(card => card.dataset.slug === slug)), 'compact search restored from URL');
  const searched = new Set(visible().map(card => card.dataset.model));
  set('#reasoning', 'low');
  assert(visible().length === catalog.filter(run => searched.has(key(run)) && run.reasoning.includes('low')).length && visible().every(card => searched.has(card.dataset.model) && card.dataset.slug.endsWith('-low')), 'compact search intersects reasoning, including fuzzy alternatives');
  document.querySelector('#clear-filters').click();
  assert(visible().length === defaultRuns.length && document.querySelector('#sort').value === 'newest' && document.querySelector('#sort [value="relevance"]').disabled, 'clear search restores newest and disables relevance');
  set('#search', '  -- … ', 'input');
  assert(visible().length === defaultRuns.length, 'punctuation-only search is empty');
  set('#search', 'nothing-here', 'input');
  assert(visible().length === 0 && !document.querySelector('#empty-state').hidden, 'unrelated query stays empty');
  document.querySelector('[data-reset]').click();
  assert(document.querySelectorAll('.vendor-logo').length === new Set(catalog.map(run => run.vendor)).size, 'every maker has a logo');
  assert([...document.querySelectorAll('.vendor-logo')].every(icon => icon.getAttribute('aria-hidden') === 'true'), 'logos do not duplicate accessible labels');
  document.querySelector('[data-vendor="DeepSeek"] path').dispatchEvent(new MouseEvent('click', {bubbles: true}));
  assert(visible().length === defaultRuns.filter(run => run.vendor === 'DeepSeek').length && location.search.includes('vendor=DeepSeek'), 'clicking the logo filters + updates URL');
  set('#reasoning', 'low');
  assert(visible().length > 0 && visible().every(card => card.dataset.slug.endsWith('-low')), 'reasoning intersection');
  set('#search', 'nothing-here', 'input');
  assert(visible().length === 0 && !document.querySelector('#empty-state').hidden, 'empty state');
  document.querySelector('[data-reset]').click();
  assert(visible().length === defaultRuns.length && document.querySelector('#empty-state').hidden, 'reset');
  assert(!document.querySelector('#follow-up'), 'no follow-up filter');
  set('#reasoning', 'high');
  document.querySelector('#clear-filters').click();
  assert(visible().length === defaultRuns.length && !new URLSearchParams(location.search).has('reasoning'), 'clear filters restores all models');
  set('#sort', 'cost');
  const missing = defaultRuns.filter(run => run.price?.amount_usd == null).map(run => run.slug);
  assert(!missing.length || visible().slice(-missing.length).every(card => missing.includes(card.dataset.slug)), 'unknown prices sorted last');
  const amounts = visible().map(card => { const run = catalog.find(run => run.slug === card.dataset.slug); return run.price?.amount_usd; }).filter(value => value != null);
  assert(amounts.every((value, index) => index === 0 || value >= amounts[index - 1]), 'cost sort includes supplemented estimates');
  set('#sort', 'newest');
  await waitFor(() => document.querySelector('.card iframe.loaded')?.contentDocument?.documentElement.localName === 'svg', 'artwork survives rapid filtering/sorting');
  const container = document.querySelector('#gallery'), move = container.moveBefore;
  container.moveBefore = undefined;
  set('#sort', 'cost'); set('#sort', 'newest');
  await waitFor(() => document.querySelector('.card iframe.loaded')?.contentDocument?.documentElement.localName === 'svg', 'legacy reparenting fallback');
  container.moveBefore = move;
  assert(!document.querySelector('#motion-toggle'), 'no global play-all button');
  const frame = document.querySelector('.card iframe.loaded'), svg = frame.contentDocument.documentElement;
  assert([...frame.contentDocument.querySelectorAll('svg')].every(clock => clock.animationsPaused()) && frame.contentDocument.getAnimations().every(animation => animation.playState === 'paused'), 'all SMIL clocks and CSS pause');
  assert([...document.querySelectorAll('.card .effort')].every(chip => chip.textContent === chip.dataset.level && getComputedStyle(chip).textTransform === 'none'), 'thinking chips use raw vocabulary');
  const colors = new Map([...document.querySelectorAll('.card .effort')].map(chip => [chip.dataset.level,getComputedStyle(chip).backgroundColor]));
  assert(new Set(colors.values()).size === colors.size, 'thinking levels have distinct colors');
  const pausedTime = svg.getCurrentTime();
  await new Promise(resolve => setTimeout(resolve, 180));
  assert(Math.abs(svg.getCurrentTime() - pausedTime) < .04, 'paused animation stays still');
  showRun('claude-fable-5.1-xhigh');
  await waitFor(() => document.querySelector('#detail-preview iframe.loaded'), 'new Claude detail artwork');
  document.querySelector('#next-run').click();
  assert(new URLSearchParams(location.search).get('run') === 'claude-fable-5.1-max', 'detail navigation stays within the model');
  document.querySelector('#previous-run').click();
  assert(new URLSearchParams(location.search).get('run') === 'claude-fable-5.1-xhigh', 'previous level stays within the model');
  document.querySelector('#detail-dialog [data-close]').click();
  await waitFor(() => !document.querySelector('#detail-dialog').open, 'Claude detail closes');
  showRun('gpt-6.1-sol-max');
  await waitFor(() => document.querySelector('#detail-preview iframe.loaded'), 'detail artwork');
  assert(document.querySelector('#detail-dialog').open && location.search.includes('run=gpt-6.1-sol-max'), 'detail + deep link');
  assert(catalog.every(run => !Object.hasOwn(run, 'providers')) && !/CPA|cliproxyapi|opencode-go/.test(JSON.stringify(catalog)), 'private invocation channels omitted');
  assert(document.querySelector('#detail-info').textContent.includes('Cost estimate · USD') && document.querySelector('#detail-info').textContent.includes('≈$') && !document.querySelector('.price-notes').open, 'unified estimate with pricing details collapsed by default');
  const targetIndex = catalog.findIndex(run => run.slug === 'gpt-6.1-sol-max');
  assert(document.querySelector('#detail-info').textContent.includes(new Intl.NumberFormat('en-US').format(catalog[targetIndex].metrics.average_tps)), 'TPS displayed');
  assert(document.activeElement.getAttribute('aria-label') === 'Close performance', 'dialog focus');
  const backgroundFrames = [...document.querySelectorAll('.card iframe.loaded')];
  assert(backgroundFrames.length && backgroundFrames.every(frame => frame.dataset.playing === 'false' && [...frame.contentDocument.querySelectorAll('svg')].every(clock => clock.animationsPaused())), 'all loaded gallery SVG clocks pause behind dialog');
  assert([...document.querySelector('#detail-preview iframe').contentDocument.querySelectorAll('svg')].every(clock=>!clock.animationsPaused()), 'detail opens with every SVG clock playing');
  assert(!document.querySelector('[data-motion],[data-restart],.preview-controls'), 'no playback, pause or restart controls');
  const detailFrame = document.querySelector('#detail-preview iframe');
  set('#language', 'zh');
  assert(document.documentElement.lang === 'zh-CN' && document.querySelector('#detail-info').textContent.includes('价格估算 · USD') && !/Pi 记录估算|公开价格估算|官方价格估算/.test(document.querySelector('#detail-info').textContent), 'Chinese unified cost labels');
  assert(document.querySelector('#detail-preview iframe') === detailFrame && document.querySelector('#detail-dialog').open, 'language switch preserves detail artwork');
  set('#language', 'en');
  document.querySelector('#next-run').click();
  assert(new URLSearchParams(location.search).get('run') === 'gpt-6.1-sol-max' && document.querySelector('#next-run').disabled, 'highest recorded level does not jump to another model');
  document.querySelector('#previous-run').click();
  assert(location.search.includes('run=gpt-6.1-sol-xhigh'), 'previous level follows native order');
  document.querySelector('#next-run').click();
  document.querySelector('#detail-dialog [data-close]').click();
  await waitFor(() => !document.querySelector('#detail-dialog').open, 'detail close');
  assert(!location.search.includes('run='), 'close restores gallery URL');
  select('gpt-6.1-sol-max');
  assert(document.querySelector('#open-compare').disabled, 'comparison requires at least two');
  select('gpt-6.1-sol-xhigh'); select('hy3-high'); select('grok-4.7-xhigh'); select('gemini-3.8-flash-high');
  assert(document.querySelectorAll('.tray-item').length === 4 && !document.querySelector('[data-compare="gemini-3.8-flash-high"]').checked, 'comparison limited to four actual runs, even across levels');
  assert(!document.querySelector('#compare-tray').hidden && !document.querySelector('#open-compare').disabled, 'comparison tray');
  document.querySelector('#open-compare').click();
  await waitFor(() => document.querySelectorAll('#comparison-content iframe.loaded').length === 4, 'comparison artworks');
  const comparisonRows = [...document.querySelectorAll('.compare-table tbody tr')];
  assert(document.querySelector('#compare-dialog').open && comparisonRows.length === 17 - 1 + 3, 'comparison retains existing metrics and separates the three error/feedback fields');
  const comparisonLabels = comparisonRows.map(row => row.querySelector('th').textContent);
  assert(['Follow-up prompts', 'XML feedback rounds', 'Request errors', 'Tool errors'].every(label => comparisonLabels.includes(label)) && !comparisonLabels.includes('Errors recorded'), 'comparison uses the same explicit feedback and error labels as run notes');
  assert(document.querySelectorAll('.compare-table thead th').length === 5, 'four comparison value columns');
  assert([...document.querySelectorAll('#comparison-content iframe')].every(frame => [...frame.contentDocument.querySelectorAll('svg')].every(clock => !clock.animationsPaused())), 'comparison autoplays all SVG clocks');
  assert(!document.querySelector('#compare-dialog [data-motion],#compare-dialog [data-restart]'), 'comparison has no playback controls');
  assert(location.search.includes('compare='), 'comparison share URL');
  const comparisonFrames = [...document.querySelectorAll('#comparison-content iframe')];
  set('#language', 'zh');
  assert(document.querySelector('.compare-table').textContent.includes('测试指标') && document.querySelector('#comparison-content iframe') === comparisonFrames[0], 'Chinese comparison preserves artwork');
  assert(document.querySelector('#compare-tray').textContent.includes('比较 4 件'), 'Chinese selection tray');
  set('#language', 'en');
  document.querySelector('#compare-dialog').dispatchEvent(new Event('cancel', {cancelable: true}));
  await waitFor(() => !document.querySelector('#compare-dialog').open, 'comparison cancel');
  document.querySelector('#clear-selection').click();
  assert(document.querySelector('#compare-tray').hidden, 'clear selection');
  const slugs = ['gpt-6.1-sol-max','gpt-6.1-sol-xhigh','hy3-high','grok-4.7-xhigh'];
  const link = pair => { const url=new URL(location.href);url.searchParams.set('compare',pair.join(','));history.replaceState(null,'',url);dispatchEvent(new PopStateEvent('popstate')); };
  for (const count of [2,3,4]) {
    link(slugs.slice(0,count));
    await waitFor(() => document.querySelectorAll('#comparison-content iframe.loaded').length === count, `${count}-way direct link`);
    assert(document.querySelector('#compare-dialog').open && document.querySelectorAll('.compare-table thead th').length === count+1, `${count}-way comparison URL`);
  }
  for (const invalid of [[slugs[0],slugs[0]],[...slugs,'gemini-3.8-flash-high'],[slugs[0],'missing-model'],[slugs[0],'claude-opus-5.5-max']]) {
    link(invalid);assert(!document.querySelector('#compare-dialog').open&&!location.search.includes('compare='), 'invalid comparison URL rejected');
  }
  document.querySelector('#clear-selection').click(); document.querySelector('#clear-filters').click();
  cardFor('MiMo V2.6 Flash').querySelector('[data-compare-model]').click();
  await waitFor(() => document.querySelectorAll('#comparison-content iframe.loaded').length === 2, 'two-level quick comparison');
  assert(new URLSearchParams(location.search).get('compare') === 'mimo-v2.6-flash-off,mimo-v2.6-flash-high', 'two recorded artworks compare directly in level order');
  const budgetRow = [...document.querySelectorAll('.compare-table tr')].find(row => row.querySelector('th')?.textContent === 'Output budget / request (incl. reasoning)');
  assert([...budgetRow.querySelectorAll('td')].map(cell => cell.textContent).join(',') === '64,000,131,072', 'comparison discloses different per-request budgets');
  document.querySelector('#compare-dialog [data-close]').click(); await waitFor(() => !document.querySelector('#compare-dialog').open, 'quick comparison returns to gallery');
  document.querySelector('#clear-selection').click();
  showRun('claude-sonnet-5.5-max');
  const dialog = document.querySelector('#detail-dialog'), historyLength = history.length;
  assert(dialog.open && new URLSearchParams(location.search).get('run') === 'claude-sonnet-5.5-max' && !document.querySelector('#detail-preview iframe,#detail-info [download],#detail-info .metric-highlights'), 'old failed-run link stays in model details without fake artwork or metrics');
  assert(document.querySelector('#detail-info').textContent.includes('64,000') && !document.querySelector('#detail-info').textContent.includes('128,000'), 'inline failure keeps model-specific evidence');
  assert(document.querySelector('#detail-levels [aria-pressed="true"]').dataset.levelRun === 'claude-sonnet-5.5-max' && !document.querySelector('#detail-levels [aria-pressed="true"]').getAttribute('aria-label').includes('No SVG delivered') && !/No SVG delivered/.test(document.querySelector('#detail-levels').textContent + document.querySelector('#level-summary').textContent), 'failed level remains selected and navigable without failure labels in either level selector');
  document.querySelector('#previous-run').click(); await waitFor(() => document.querySelector('#detail-preview iframe.loaded'), 'failure to delivered sibling');
  assert(document.querySelector('#detail-dialog') === dialog && new URLSearchParams(location.search).get('run') === 'claude-sonnet-5.5-xhigh', 'failure switches back to artwork without leaving the model');
  document.querySelector('#next-run').click();
  assert(dialog.open && !document.querySelector('#detail-preview iframe') && history.length === historyLength, 'level changes replace URL and do not add back-stack entries');
  set('#language', 'zh'); assert(document.querySelector('#detail-info').textContent.includes('思考阶段耗尽输出预算') && document.querySelector('#detail-preview').textContent.includes('未交付 SVG'), 'inline failure and level state translate together'); set('#language', 'en');
  document.querySelector('#detail-dialog [data-close]').click(); await waitFor(() => !dialog.open, 'one close after level changes returns to gallery');
  select('gpt-6.1-sol-max'); select('hy3-high');
  cardFor('Claude Sonnet 5.5').querySelector('[data-compare-model]').click();
  assert(dialog.open && document.querySelector('#level-overview').open && document.querySelectorAll('#level-summary tbody tr').length === 5, 'multi-level model opens an in-model picker with all records');
  assert(document.querySelectorAll('.tray-item').length === 2 && document.querySelector('#compare-level-selection').disabled, 'entering local picker preserves cross-model selection until comparison is committed');
  const failedChoice = document.querySelector('[data-level-compare="claude-sonnet-5.5-max"]');
  assert(failedChoice.disabled && [...failedChoice.closest('tr').querySelectorAll('td')].slice(1).map(cell => cell.textContent).join('|') === '—|—|Estimate unavailable|—', 'failed level has no fabricated metrics and does not infer a cost from output alone');
  failedChoice.checked = true; failedChoice.dispatchEvent(new Event('change', {bubbles:true}));
  assert(!failedChoice.checked && document.querySelector('#compare-level-selection').disabled, 'failure cannot enter local comparison selection');
  for (const level of ['low','medium','high','xhigh']) {
    const box = document.querySelector('[data-level-compare="claude-sonnet-5.5-'+level+'"]'); box.checked = true; box.dispatchEvent(new Event('change',{bubbles:true}));
  }
  document.querySelector('#detail-levels [data-level-run="claude-sonnet-5.5-xhigh"]').click();
  await waitFor(() => document.querySelector('#detail-preview iframe.loaded'), 'picker level switch');
  const pickerFrame = document.querySelector('#detail-preview iframe');
  assert(document.querySelector('#level-overview').open && document.querySelectorAll('[data-level-compare]:checked').length === 4, 'local selections survive level switching');
  set('#language', 'zh');
  assert(document.querySelector('#detail-preview iframe') === pickerFrame && document.querySelector('#compare-level-selection').textContent.includes('比较 4 件') && document.querySelector('#level-selection-count').textContent.includes('4 / 4'), 'language change preserves picker selection and artwork'); set('#language', 'en');
  document.querySelector('#compare-level-selection').click(); await waitFor(() => document.querySelectorAll('#comparison-content iframe.loaded').length === 4, 'same-model four-level comparison');
  assert([...document.querySelectorAll('.compare-model-header h3')].every(node => node.textContent === 'Claude Sonnet 5.5') && document.querySelectorAll('.tray-item').length === 4, 'same-model comparison commits four exact records');
  document.querySelector('#compare-dialog [data-close]').click(); await waitFor(() => !document.querySelector('#compare-dialog').open, 'comparison returns to model context');
  assert(dialog.open && new URLSearchParams(location.search).get('run') === 'claude-sonnet-5.5-xhigh', 'closing same-model comparison restores chosen level');
  document.querySelector('#detail-dialog [data-close]').click(); await waitFor(() => !dialog.open, 'picker model closes');
  document.querySelector('#clear-selection').click(); document.querySelector('#clear-filters').click();
  cardFor('GPT-6.1 Sol').querySelector('[data-compare-model]').click();
  for (const box of document.querySelectorAll('[data-level-compare]')) { box.checked = true; box.dispatchEvent(new Event('change',{bubbles:true})); }
  assert(document.querySelectorAll('[data-level-compare]:checked').length === 4 && !document.querySelector('[data-level-compare="gpt-6.1-sol-max"]').checked, 'local picker enforces four artworks without losing prior choices');
  document.querySelector('#detail-dialog [data-close]').click(); await waitFor(() => !dialog.open, 'limited picker closes');
  assert(cardFor('DeepSeek V4 Flash 0731').querySelector('[data-compare-model]').disabled, 'one-artwork model does not offer impossible level comparison');
  assert(document.documentElement.scrollWidth <= innerWidth, 'no horizontal overflow');
  showRun('gpt-6.1-sol-max');
  await waitFor(() => document.querySelector('#detail-preview iframe.loaded'), 'failure-path artwork');
  document.querySelector('#detail-preview iframe').src = './missing-test-artwork.svg';
  await waitFor(() => document.querySelector('#detail-preview [role="status"]'), 'failed preview feedback');
  assert(document.querySelector('#detail-preview [role="status"]').textContent.includes('download the SVG') && document.querySelector('#detail-info [download]'), 'failed preview offers original SVG');
  set('#language', 'zh');
  assert(document.querySelector('#detail-preview [role="status"]').textContent.includes('下载 SVG'), 'failure feedback is translated');
  assert(!/CPA|cliproxyapi|opencode-go/.test(document.documentElement.outerHTML), 'no private channels in page');
  return checks;
}

try {
  let port;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (launchError) throw launchError;
    try { port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; break; }
    catch { await delay(100); }
  }
  if (!port) throw new Error('Chrome did not start');
  const targets = await (await fetch(`http://localhost:${port}/json`)).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data), callbacks = pending.get(message.id);
    if (!callbacks) return;
    pending.delete(message.id);
    if (message.error) callbacks.reject(new Error(message.error.message));
    else callbacks.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId; pending.set(id, {resolve, reject}); socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  await send('Page.enable');
  const reload = async (url) => {
    await send(url ? 'Page.navigate' : 'Page.reload', url ? {url} : {});
    for (let attempt = 0; attempt < 100; attempt++) {
      try { if (await evaluate(`document.readyState!=='loading'&&document.querySelector('#results-status')?.textContent&&document.querySelector('#language')${url ? `&&location.href===${JSON.stringify(new URL(url).href)}&&Boolean(document.querySelector('#detail-dialog').open||document.querySelector('#compare-dialog').open)===${new URL(url).searchParams.has('run') || new URL(url).searchParams.has('compare')}` : ''}`)) return; }
      catch { /* A reload briefly destroys the old execution context. */ }
      await delay(50);
    }
    throw new Error('Reloaded gallery did not initialize');
  };
  const priceLocale = process.argv[3]?.match(/^--prices-(en|zh)$/)?.[1];
  if (process.argv[3] === '--releases') {
    const userAgent = await evaluate('navigator.userAgent');
    await send('Emulation.setUserAgentOverride', {userAgent, acceptLanguage:'en-US,en'});
    const results = [];
    for (const width of [1440,390]) {
      await send('Emulation.setDeviceMetricsOverride', {width,height:1000,deviceScaleFactor:1,mobile:width===390});
      await send('Emulation.setTouchEmulationEnabled', {enabled:width===390});
      for (const scheme of ['light','dark']) {
        await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme',value:scheme}]});
        await reload(process.argv[2] || 'http://localhost:8765');
        results.push({width,scheme,...await evaluate(`(${releaseSortSmoke.toString()})()`)});
      }
    }
    console.log('RELEASE_SORT ' + JSON.stringify(results));
    console.log(`PASS · real Chrome · ${results.reduce((total,result)=>total+result.checks,0)} release-sort checks`);
  } else if (reportRange) {
    const userAgent = await evaluate('navigator.userAgent');
    await send('Emulation.setUserAgentOverride', {userAgent, acceptLanguage: 'en-US,en'});
    await send('Emulation.setDeviceMetricsOverride', {width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await reload(process.argv[2] || 'http://localhost:8765');
    const result = await evaluate(`(${reportSmoke.toString()})(${JSON.stringify(reportRange[1])},${Number(reportRange[2])},${Number(reportRange[3])})`);
    console.log('REPORT_EVIDENCE ' + JSON.stringify(result));
    console.log(`PASS · real Chrome · ${result.checks} report checks / ${result.language}`);
  } else if (localEvidenceRange) {
    const userAgent = await evaluate('navigator.userAgent');
    await send('Emulation.setUserAgentOverride', {userAgent, acceptLanguage: 'en-US,en'});
    await send('Emulation.setDeviceMetricsOverride', {width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await reload(process.argv[2] || 'http://localhost:8765');
    const result = await evaluate(`(${localEvidenceSmoke.toString()})(${Number(localEvidenceRange[1])},${Number(localEvidenceRange[2])})`);
    console.log('LOCAL_EVIDENCE ' + JSON.stringify(result));
    console.log(`PASS · real Chrome · ${result.checks} local evidence checks`);
  } else if (priceLocale) {
    const userAgent=await evaluate('navigator.userAgent');
    await send('Emulation.setUserAgentOverride',{userAgent,acceptLanguage:'en-US,en'});
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await reload(process.argv[2] || 'http://localhost:8765');
    const checks=await evaluate(`(${priceConditionSmoke.toString()})(${JSON.stringify(priceLocale)})`);
    console.log(`PASS · real Chrome · ${checks.length} price-condition checks / ${priceLocale}`);
  } else {
  const userAgent = await evaluate('navigator.userAgent');
  await send('Emulation.setUserAgentOverride', {userAgent, acceptLanguage: 'en-US,en'});
  await send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false});
  await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'no-preference'}]});
  for (const scheme of ['light', 'dark']) {
    await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: scheme}]});
    const failureUrl = new URL(process.argv[2] || 'http://localhost:8765');
    failureUrl.searchParams.set('run', 'claude-haiku-5-5-high');
    await reload(failureUrl.href);
    await evaluate(`(async()=>{const start=performance.now();while(!document.querySelector('#detail-preview iframe.loaded')){if(performance.now()-start>5000)throw Error('Haiku artwork did not load');await new Promise(r=>setTimeout(r,20))}document.querySelector('#detail-levels [data-level-run="claude-haiku-5-5-xhigh"]').click()})()`);
    const contrast = await evaluate(`(()=>{const linear=v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4},lum=c=>c.match(/[\\d.]+/g).slice(0,3).map(Number).map(linear).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0),stage=document.querySelector('#detail-preview'),bg=lum(getComputedStyle(stage).backgroundColor);return Math.min(...[...stage.querySelectorAll('.failure-title,.failure-status')].map(n=>{const fg=lum(getComputedStyle(n).color);return (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05)}))})()`);
    if (process.env.UI_SCREENSHOT_DIR) await writeFile(join(process.env.UI_SCREENSHOT_DIR, `placeholder-${scheme}.png`), Buffer.from((await send('Page.captureScreenshot', {format:'png'})).data, 'base64'));
    if (contrast < 4.5) throw Error(`${scheme} failure placeholder contrast is ${contrast.toFixed(2)}, expected ≥4.5`);
    await evaluate(`document.querySelector('[data-card-run="claude-sonnet-5.5-max"]').click()`);
    const placeholder = await evaluate(`(()=>{const stage=document.querySelector('[data-slug="claude-sonnet-5.5-max"] .preview');return {colors:[...stage.querySelectorAll('.failure-title,.failure-status')].map(n=>getComputedStyle(n).color),background:getComputedStyle(stage).backgroundColor,text:stage.textContent}})()`);
    const luminance = color => color.match(/[\d.]+/g).slice(0,3).map(Number).map(v => {v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    const bg = luminance(placeholder.background);
    if (!placeholder.colors.length || placeholder.colors.some(color => {const fg=luminance(color);return (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05)<4.5}) || !placeholder.text.includes('Output truncated')) throw Error(`${scheme} list placeholder is unreadable or hides the failure reason`);
    const point = await evaluate(`(async()=>{document.querySelector('#detail-dialog [data-close]').click();const start=performance.now();while(document.querySelector('#detail-dialog').open){if(performance.now()-start>5000)throw Error('Result did not close');await new Promise(r=>setTimeout(r,20))}const stage=document.querySelector('[data-slug="claude-sonnet-5.5-max"] .preview');stage.scrollIntoView({block:'center',behavior:'instant'});await new Promise(r=>requestAnimationFrame(r));const r=stage.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await send('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',clickCount:1,...point});
    await send('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',clickCount:1,...point});
    if (!await evaluate(`document.querySelector('#detail-dialog').open && new URLSearchParams(location.search).get('run')==='claude-sonnet-5.5-max'`)) throw Error(`${scheme} pointer click did not open the failed result`);
  }
  await send('Emulation.setEmulatedMedia', {features: [{name:'prefers-color-scheme',value:'light'}, {name:'prefers-reduced-motion',value:'no-preference'}]});
  await reload(process.argv[2] || 'http://localhost:8765');
  await evaluate(`document.querySelector('#reasoning').value='xhigh';document.querySelector('#reasoning').dispatchEvent(new Event('change',{bubbles:true}))`);
  const stillRect = await evaluate(`(async()=>{const frame=document.querySelector('[data-slug="gpt-6.1-sol-xhigh"] iframe');frame.scrollIntoView({block:'center',behavior:'instant'});const start=performance.now();while(!frame.classList.contains('loaded')){if(performance.now()-start>5000)throw Error('xhigh artwork not ready');await new Promise(r=>setTimeout(r,30))}await frame.contentDocument.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const r=frame.getBoundingClientRect();return {x:r.x+scrollX,y:r.y+scrollY+r.height*.75,width:r.width,height:r.height*.25,scale:1}})()`);
  const stillBefore = await send('Page.captureScreenshot', {format:'png',clip:stillRect});
  await delay(240);
  const stillAfter = await send('Page.captureScreenshot', {format:'png',clip:stillRect});
  const changed = await evaluate(`(${pixelChanges.toString()})(${JSON.stringify(stillBefore.data)},${JSON.stringify(stillAfter.data)})`);
  if (changed > 8) {
    await writeFile(join(tmpdir(),'anteater-paused-before.png'),Buffer.from(stillBefore.data,'base64'));
    await writeFile(join(tmpdir(),'anteater-paused-after.png'),Buffer.from(stillAfter.data,'base64'));
    throw Error(`gpt-6.1-sol-xhigh changes visually while paused: ${changed} pixels (including its ground)`);
  }
  await evaluate(`document.querySelector('[data-slug="gpt-6.1-sol-xhigh"] iframe').contentDocument.querySelector('svg svg')?.unpauseAnimations()`);
  const movingBefore = await send('Page.captureScreenshot', {format:'png',clip:stillRect});
  await delay(240);
  const movingAfter = await send('Page.captureScreenshot', {format:'png',clip:stillRect});
  if (await evaluate(`(${pixelChanges.toString()})(${JSON.stringify(movingBefore.data)},${JSON.stringify(movingAfter.data)})`) <= 8) throw Error('Pixel check cannot detect the legacy moving-road bug');
  await evaluate(`(()=>{const s=document.querySelector('[data-slug="gpt-6.1-sol-xhigh"] iframe').contentDocument.querySelector('svg svg');s?.pauseAnimations();s?.setCurrentTime(0)})()`);
  await evaluate(`document.querySelector('#clear-filters').click();scrollTo({top:0,behavior:'instant'})`);
  const point = await evaluate(`(async()=>{const start=performance.now();while(!document.querySelector('.card iframe.loaded')){if(performance.now()-start>5000)throw Error('Artwork not ready');await new Promise(r=>setTimeout(r,30))}const rect=document.querySelector('.preview').getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`);
  await send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
  if (!await evaluate(`(async()=>{await new Promise(r=>setTimeout(r,180));return !document.querySelector('.card iframe.loaded').contentDocument.documentElement.animationsPaused()})()`)) throw new Error('Mouse hover did not play artwork');
  await send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 0, y: 0});
  if (!await evaluate(`(async()=>{await new Promise(r=>setTimeout(r,50));return document.querySelector('.card iframe.loaded').contentDocument.documentElement.animationsPaused()})()`)) throw new Error('Mouse leave did not pause artwork');
  const checks = await evaluate(`(${smoke.toString()})()`);
  checks.push('light and dark truncated-placeholder text contrast', 'light and dark list failure placeholder contrast', 'real pointer opens failure details in both themes');
  await reload(process.argv[2] || 'http://localhost:8765');
  await evaluate(`document.querySelector('#language').value='en';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}))`);
  const priceSlug = await evaluate(`JSON.parse(document.querySelector('#catalog-data').textContent).find(run=>run.price.model_id==='deepseek-flash'&&run.reasoning.includes('high')).slug`);
  const assumptionSlug = await evaluate(`JSON.parse(document.querySelector('#catalog-data').textContent).find(run=>run.price.estimate_kind==='conditional_assumption').slug`);
  const pricePoint = async selector => evaluate(`(async()=>{const button=document.querySelector(${JSON.stringify(selector)});button.scrollIntoView({block:'center',inline:'center',behavior:'instant'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const rect=button.getBoundingClientRect();return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}})()`);
  const tooltipFits = `(()=>{const tip=document.querySelector('.price-tooltip:popover-open');if(!tip)return false;const r=tip.getBoundingClientRect();return r.left>=11&&r.right<=innerWidth-11&&r.top>=11&&r.bottom<=innerHeight-11&&tip.textContent.includes('Peak')})()`;
  await evaluate(`document.querySelector('[data-card-run="'+${JSON.stringify(priceSlug)}+'"]').click()`);
  const priceSelector = `[data-slug="${priceSlug}"] [data-price] .price-warning`;
  await send('Input.dispatchMouseEvent', {type:'mouseMoved',...await pricePoint(priceSelector)});
  if (!await evaluate(tooltipFits)) throw Error('Real mouse hover did not show the DeepSeek peak-rate alternative inside the viewport');
  const tipPoint = await evaluate(`(()=>{const r=document.querySelector('.price-tooltip:popover-open').getBoundingClientRect();return {x:r.x+20,y:r.y+40}})()`);
  await send('Input.dispatchMouseEvent', {type:'mouseMoved',...tipPoint});
  await delay(240);
  if (!await evaluate(`Boolean(document.querySelector('.price-tooltip:popover-open'))`)) throw Error('Price tooltip disappears while the pointer is reading it');
  await send('Input.dispatchMouseEvent', {type:'mouseMoved',x:1,y:1});
  await delay(240);
  if (!await evaluate(`(async()=>{const start=performance.now();while(document.querySelector('.price-tooltip:popover-open')){if(performance.now()-start>1500)return false;await new Promise(r=>setTimeout(r,30));}return true})()`)) throw Error('Unpinned price tooltip does not close after the pointer leaves: '+JSON.stringify(await evaluate(`({focus:document.activeElement.outerHTML.slice(0,300),open:[...document.querySelectorAll('.price-tooltip:popover-open')].map(t=>t.id)})`)));
  checks.push('real mouse hover shows DeepSeek alternatives', 'price tooltip remains readable under the pointer', 'pointer leave closes the unpinned tooltip');
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:1000,deviceScaleFactor:1,mobile:true});
  await send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
  const priceTouch = await pricePoint(priceSelector);
  await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[priceTouch]});
  await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  if (!await evaluate(tooltipFits) || !await evaluate(`!document.querySelector('dialog[open]')&&!new URLSearchParams(location.search).has('run')`)) throw Error('Touching the price marker fails to show its alternative or opens a performance');
  await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[priceTouch]});
  await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  if (!await evaluate(`!document.querySelector('.price-tooltip:popover-open')`)) throw Error('Second touch does not dismiss price conditions');
  checks.push('touch opens price conditions without navigation at 390px', 'second touch dismisses price conditions');
  await send('Emulation.setTouchEmulationEnabled',{enabled:false});
  const pricedUrl = new URL(process.argv[2] || 'http://localhost:8765');pricedUrl.searchParams.set('run',priceSlug);
  await reload(pricedUrl.href);
  await evaluate(`document.querySelector('#detail-info .price-warning').focus()`);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  if (!await evaluate(`document.querySelector('#detail-dialog').open&&!document.querySelector('.price-tooltip:popover-open')`)) throw Error('Escape on price conditions closes the enclosing performance');
  await evaluate(`document.querySelector('#level-overview').open=true`);
  const tablePrice = `#level-summary [data-level-run="${priceSlug}"]`;
  await evaluate(`document.querySelector(${JSON.stringify(tablePrice)}).closest('tr').querySelector('.price-warning').dataset.priceTest='overview'`);
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',...await pricePoint('[data-price-test="overview"]')});
  if (!await evaluate(tooltipFits)) throw Error('Level-table price tooltip is clipped by the horizontally scrolling overview');
  checks.push('real Escape keeps the performance open', 'overview price tooltip escapes horizontal clipping');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  const pricedCompare = new URL(process.argv[2] || 'http://localhost:8765');pricedCompare.searchParams.set('compare',priceSlug+',hy4-high,'+assumptionSlug);
  await reload(pricedCompare.href);
  if (!await evaluate(`document.querySelectorAll('.compare-table .price-warning').length===3&&document.querySelectorAll('.compare-table .price-assumption').length===1`)) throw Error('Comparison prices omit their conditions or cache assumption');
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',...await pricePoint('.compare-table .price-warning')});
  if (!await evaluate(tooltipFits)) throw Error('Comparison price conditions are clipped or missing');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  if (!await evaluate(`document.querySelector('#compare-dialog').open&&!document.querySelector('.price-tooltip:popover-open')`)) throw Error('Price Escape closes the enclosing comparison');
  checks.push('comparison prices include time, promotion and cache conditions', 'comparison tooltip is visible in the top layer', 'Escape keeps the comparison open');
  for(const choice of ['en','zh']) for(const scheme of ['light','dark']) for(const width of [320,390,768,1440]) {
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
    await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
    await send('Emulation.setTouchEmulationEnabled',{enabled:width<600,maxTouchPoints:1});
    await evaluate(`document.querySelector('#language').value='${choice}';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}))`);
    const issues=await evaluate(`(${priceLayoutIssues.toString()})()`);
    if(issues.length) throw Error(`${choice} / ${scheme} comparison price layout at ${width}px: ${JSON.stringify(issues)}`);
    if(!await evaluate(`document.querySelector('.compare-table .price-assumption').checkVisibility()&&document.querySelector('#compare-dialog').scrollWidth<=document.querySelector('#compare-dialog').clientWidth`)) throw Error('Cache-assumption comparison label is hidden or overflows');
    checks.push(`${choice} / ${scheme} comparison assumption and price markers fit at ${width}px`);
  }
  const assumedDetail = new URL(process.argv[2] || 'http://localhost:8765');assumedDetail.searchParams.set('run',assumptionSlug);
  await reload(assumedDetail.href);
  await evaluate(`document.querySelector('#level-overview').open=true`);
  for(const choice of ['en','zh']) for(const scheme of ['light','dark']) for(const width of [320,390,768,1440]) {
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
    await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
    await send('Emulation.setTouchEmulationEnabled',{enabled:width<600,maxTouchPoints:1});
    await evaluate(`document.querySelector('#language').value='${choice}';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#level-overview').open=true`);
    const issues=await evaluate(`(${priceLayoutIssues.toString()})()`);
    if(issues.length) throw Error(`${choice} / ${scheme} assumption detail layout at ${width}px: ${JSON.stringify(issues)}`);
    if(!await evaluate(`document.querySelector('#detail-info .price-assumption').checkVisibility()&&document.querySelector('#level-summary .price-assumption').checkVisibility()&&document.querySelector('#detail-dialog').scrollWidth<=document.querySelector('#detail-dialog').clientWidth`)) throw Error('Cache-assumption detail or level table label is hidden or overflows');
    const accessibility=await send('Accessibility.getFullAXTree');
    const label=choice==='zh'?'假定隐式缓存':'Assumes implicit cache';
    if(!accessibility.nodes.some(node=>!node.ignored&&node.name?.value===label)) throw Error('Visible cache assumption is missing from the accessibility tree');
    checks.push(`${choice} / ${scheme} detail and overview assumptions are accessible and fit at ${width}px`);
  }
  await send('Emulation.setTouchEmulationEnabled',{enabled:false});
  await reload(process.argv[2] || 'http://localhost:8765');
  await evaluate(`document.querySelector('#language').value='auto';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}))`);
  await send('Emulation.setUserAgentOverride', {userAgent, acceptLanguage: 'zh-CN,zh,en'});
  // A forced iframe navigation in the failure fixture creates child history entries.
  // Start a fresh top-level page instead of treating them as gallery navigation.
  await reload(process.argv[2] || 'http://localhost:8765');
  if (!await evaluate(`document.documentElement.lang==='zh-CN'&&document.querySelector('#language').value==='auto'&&document.querySelector('#search').placeholder==='搜索模型…'`)) throw new Error('Browser Chinese was not selected automatically');
  checks.push('paused road pixel stability with moving-road positive control', 'real hover playback', 'mouseleave pause', 'automatic browser Chinese');
  for (const scheme of ['light','dark']) {
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
    for (const choice of ['zh', 'en']) {
      await evaluate(`document.querySelector('#language').value='${choice}';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}))`);
      for (const width of [320,390,768,1024,1440,1920]) {
        await send('Emulation.setDeviceMetricsOverride', {width, height: 1000, deviceScaleFactor: 1, mobile: width < 600});
        const okay = await evaluate(`document.documentElement.scrollWidth<=innerWidth&&[...document.querySelectorAll('.card')].every(card=>card.scrollWidth<=card.clientWidth)`);
        if (!okay) throw new Error(`${scheme} / ${choice} layout overflows at ${width}px`);
        const priceIssues=await evaluate(`(${priceLayoutIssues.toString()})()`);
        if(priceIssues.length) throw Error(`${scheme} / ${choice} price layout at ${width}px: ${JSON.stringify(priceIssues)}`);
        const assumptionIssues=await evaluate(`(()=>{const issues=[];for(const run of JSON.parse(document.querySelector('#catalog-data').textContent).filter(run=>run.price.estimate_kind==='conditional_assumption')){const button=document.querySelector('[data-card-run="'+run.slug+'"]');button.click();const card=button.closest('.card'),label=card.querySelector('[data-price-label] .price-assumption');if(!label?.checkVisibility()||label.textContent!==run.price.assumption_label['${choice}']||card.scrollWidth>card.clientWidth)issues.push({kind:'assumption-card',slug:run.slug});issues.push(...(${priceLayoutIssues.toString()})())}return issues})()`);
        if(assumptionIssues.length) throw Error(`${scheme} / ${choice} assumption card layout at ${width}px: ${JSON.stringify(assumptionIssues)}`);
        checks.push(`${scheme} / ${choice} price markers and metric rows align at ${width}px`);
      }
    }
  }
  checks.push('Chinese and English layouts in both themes at six widths');
  for (const choice of ['zh','en']) for (const width of [320,390,768,1440]) {
    await send('Emulation.setDeviceMetricsOverride', {width,height:1000,deviceScaleFactor:1,mobile:width<600});
    await evaluate(`document.querySelector('#language').value='${choice}';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}));for(const slug of ['gpt-6.1-sol-max','gpt-6.1-sol-xhigh','hy3-high','grok-4.7-xhigh']){const filter=document.querySelector('#reasoning');filter.value=slug.split('-').at(-1);filter.dispatchEvent(new Event('change',{bubbles:true}));const box=document.querySelector('[data-compare="'+slug+'"]');box.checked=true;box.dispatchEvent(new Event('change',{bubbles:true}))}`);
    if (!await evaluate(`document.querySelector('#compare-tray').scrollWidth<=document.querySelector('#compare-tray').clientWidth&&document.documentElement.scrollWidth<=innerWidth`)) throw Error(`${choice} four-item tray overflows at ${width}`);
    if (width>600 && !await evaluate(`(()=>{const a=document.querySelector('.tray-actions').getBoundingClientRect(),i=document.querySelector('.tray-items').getBoundingClientRect();return Math.abs(a.y+a.height/2-i.y-i.height/2)<1})()`)) throw Error(`${choice} four-item tray actions misaligned at ${width}`);
    await evaluate(`document.querySelector('#open-compare').click()`);
    if (!await evaluate(`(async()=>{const start=performance.now();while(document.querySelectorAll('#comparison-content iframe.loaded').length!==4){if(performance.now()-start>5000)throw Error('Four artworks not ready');await new Promise(r=>setTimeout(r,30))}const d=document.querySelector('#compare-dialog');return d.scrollWidth<=d.clientWidth&&[...document.querySelectorAll('.compare-artworks section')].every(s=>s.scrollWidth<=s.clientWidth)})()`)) throw Error(`${choice} four-item comparison overflows at ${width}`);
    await evaluate(`document.querySelector('#compare-dialog [data-close]').click()`);
    await evaluate(`(async()=>{while(document.querySelector('#compare-dialog').open)await new Promise(r=>setTimeout(r,20));document.querySelector('#clear-selection').click()})()`);
  }
  checks.push('four-way tray and comparison bilingual layouts');
  await reload(process.argv[2] || 'http://localhost:8765');
  if (!await evaluate(`document.documentElement.lang==='en-US'&&document.querySelector('#language').value==='en'`)) throw new Error('Manual language preference was not preserved');
  await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme',value:'dark'},{name:'prefers-reduced-motion',value:'no-preference'}]});
  if (!await evaluate(`(()=>{const linear=v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4},lum=c=>c.match(/[\\d.]+/g).slice(0,3).map(Number).map(linear).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);return [...document.querySelectorAll('.model-levels [aria-pressed="true"] .effort')].every(chip=>{const s=getComputedStyle(chip),a=lum(s.color),b=lum(s.backgroundColor);return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)>=4.5})})()`)) throw Error('Dark-mode selected level text lacks contrast');
  await send('Emulation.setEmulatedMedia', {features:[{name:'forced-colors',value:'active'},{name:'prefers-reduced-motion',value:'no-preference'}]});
  if (!await evaluate(`[...document.querySelectorAll('.language-control,.filter-selects > label')].every(label=>getComputedStyle(label.querySelector('select')).appearance==='auto'&&getComputedStyle(label,'::after').display==='none')`)) throw Error('High contrast does not restore native select indicators');
  checks.push('dark selected-level contrast', 'high-contrast native select indicators');
  await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme',value:'light'},{name:'prefers-reduced-motion',value:'no-preference'}]});
  await send('Emulation.setDeviceMetricsOverride', {width:390,height:1000,deviceScaleFactor:1,mobile:true});
  await send('Emulation.setTouchEmulationEnabled', {enabled:true,maxTouchPoints:1});
  const levelTouch = await evaluate(`(()=>{const b=document.querySelector('[data-card-run="mimo-v2.6-pro-high"]');b.scrollIntoView({block:'center',behavior:'instant'});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[levelTouch]});
  await send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
  if (!await evaluate(`!document.querySelector('dialog[open]')&&!new URLSearchParams(location.search).has('run')&&document.querySelector('[data-card-run="mimo-v2.6-pro-high"]').getAttribute('aria-pressed')==='true'`)) throw Error('Touch level selection opens a dialog instead of switching its card');
  await evaluate(`document.querySelector('[data-card-run="mimo-v2.6-pro-off"]').focus()`);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',windowsVirtualKeyCode:13});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  if (!await evaluate(`!document.querySelector('dialog[open]')&&document.activeElement.dataset.cardRun==='mimo-v2.6-pro-off'&&document.activeElement.getAttribute('aria-pressed')==='true'`)) throw Error('Keyboard level selection state: '+JSON.stringify(await evaluate(`({focus:document.activeElement.outerHTML,open:!!document.querySelector('dialog[open]'),slug:document.querySelector('[data-card-run="mimo-v2.6-pro-off"]').closest('.card').dataset.slug})`)));
  checks.push('touch level selection stays in list', 'keyboard Enter switches card and retains focus');
  await evaluate(`document.querySelector('.preview').scrollIntoView({block:'center',behavior:'instant'})`);
  const touch = await evaluate(`const rect=document.querySelector('.preview').getBoundingClientRect();({x:rect.x+rect.width/2,y:rect.y+20})`);
  await send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[touch]});
  await send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
  if (!await evaluate(`(async()=>{const start=performance.now();while(!document.querySelector('#detail-preview iframe.loaded')){if(performance.now()-start>5000)throw Error('Touch detail failed');await new Promise(r=>setTimeout(r,30))}return [...document.querySelector('#detail-preview iframe').contentDocument.querySelectorAll('svg')].every(clock=>!clock.animationsPaused())})()`)) throw new Error('Touch detail did not autoplay');
  if (!await evaluate(`!document.querySelector('#detail-dialog [data-motion],#detail-dialog [data-restart]')`)) throw new Error('Touch detail has playback controls');
  checks.push('persisted manual language', 'touch detail autoplay without controls');
  const waitForMotion = paused => evaluate(`(async()=>{const start=performance.now();while(performance.now()-start<5000){const frame=document.querySelector('#detail-preview iframe'),clocks=[...frame.contentDocument.querySelectorAll('svg')];if(clocks.length&&matchMedia('(prefers-reduced-motion: reduce)').matches===${paused}&&frame.dataset.playing===String(${!paused})&&clocks.every(clock=>clock.animationsPaused()===${paused}))return true;await new Promise(r=>setTimeout(r,30))}return false})()`);
  await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  if (!await waitForMotion(true)) throw Error('Reduced-motion preference was ignored');
  await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  if (!await waitForMotion(false)) throw Error('Detail did not resume when reduced motion was disabled');
  checks.push('autoplay respects reduced-motion preference changes');
  await reload(process.argv[2] || 'http://localhost:8765');
  await evaluate(`(()=>{const c=[...document.querySelectorAll('.card')].find(c=>JSON.parse(c.dataset.model)[1]==='GPT-6.1 Sol');c.querySelector('[data-compare-model]').click()})()`);
  if (!await evaluate(`(()=>{const d=document.querySelector('#detail-dialog'),top=document.querySelector('.detail-top').getBoundingClientRect(),close=d.querySelector('[data-close]').getBoundingClientRect(),overview=document.querySelector('#level-overview').getBoundingClientRect();return d.open&&d.scrollWidth<=d.clientWidth&&close.top>=0&&close.bottom<=innerHeight&&overview.top>=top.bottom-2})()`)) throw Error('Mobile picker hides its controls or overflows');
  await evaluate(`document.querySelector('.level-summary-wrap').focus()`);
  const pickerRun = await evaluate(`new URLSearchParams(location.search).get('run')`);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await delay(150);
  if (!await evaluate(`document.querySelector('.level-summary-wrap').scrollLeft>0&&new URLSearchParams(location.search).get('run')===${JSON.stringify(pickerRun)}`)) throw Error('Overview arrow keys change level instead of scrolling its table');
  await evaluate(`document.querySelector('#detail-levels [data-level-run="gpt-6.1-sol-low"]').click();document.querySelector('#detail-levels [aria-pressed="true"]').focus()`);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  if (!await evaluate(`new URLSearchParams(location.search).get('run')==='gpt-6.1-sol-medium'&&document.activeElement.dataset.levelRun==='gpt-6.1-sol-medium'`)) throw Error('Keyboard level navigation loses selected state or focus');
  checks.push('mobile picker keeps close/level controls visible', 'overview keyboard scrolling does not navigate levels', 'keyboard level navigation retains focus');
  const oldFailure = new URL(process.argv[2] || 'http://localhost:8765');oldFailure.searchParams.set('run','claude-opus-5.5-max');
  await reload(oldFailure.href);
  if (!await evaluate(`document.querySelector('#detail-dialog').open&&!document.querySelector('#detail-preview iframe')&&document.querySelector('#detail-info').textContent.includes('128,000')&&document.querySelector('#detail-levels [aria-pressed="true"]').dataset.levelRun==='claude-opus-5.5-max'`)) throw Error('Old failed-run URL is not restored on reload');
  checks.push('old failed-run URL survives full reload');
  const queryUrl = new URL(process.argv[2] || 'http://localhost:8765');
  queryUrl.searchParams.set('q', 'g pt6');
  await reload(queryUrl.href);
  if (!await evaluate(`document.querySelector('#search').value==='g pt6'&&document.querySelector('#sort').value==='relevance'&&document.querySelector('.card:not([hidden])').dataset.slug.startsWith('gpt-6')`)) throw Error('Search URL did not survive a full reload');
  checks.push('fuzzy search survives full reload');
  queryUrl.searchParams.set('sort', 'newest');
  await reload(queryUrl.href);
  if (!await evaluate(`document.querySelector('#sort').value==='newest'&&document.querySelector('#search').value==='g pt6'`)) throw Error('Explicit newest sort did not survive reload');
  checks.push('explicit search sort survives full reload');
  await send('Emulation.setTouchEmulationEnabled', {enabled:false});
  for (const slug of ['claude-opus-5.5-max', 'claude-sonnet-5.5-max']) {
    const caseUrl = new URL('cases/' + slug + '/', process.argv[2] || 'http://localhost:8765/').href;
    await send('Page.navigate', {url:caseUrl});
    let ready = false;
    for (let attempt=0;attempt<100;attempt++) {
      try { if (await evaluate(`location.href===${JSON.stringify(caseUrl)}&&document.readyState==='complete'&&document.querySelector('.case-page')&&document.title.includes('SVG')`)) {ready=true;break;} } catch {}
      await delay(50);
    }
    if (!ready) throw Error('Failure page did not initialize: ' + slug);
    if (!await evaluate(`!document.querySelector('iframe,[download],[data-motion]')&&document.querySelector('.case-related').href.includes('xhigh')&&document.querySelector('.skip-link').href===location.href+'#case'&&document.querySelector('.brand').href===new URL('../../',location.href).href`)) throw Error('Failure page links or state invalid');
    checks.push('standalone failure page links and no false artwork: ' + slug);
    await evaluate(`document.querySelector('#language').value='auto';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}))`);
    await send('Page.reload');
    let autoChinese = false;
    for (let attempt=0;attempt<100;attempt++) {
      try { if (await evaluate(`document.readyState==='complete'&&document.documentElement.lang==='zh-CN'&&document.querySelector('#language').value==='auto'&&document.title.includes('未交付 SVG')`)) {autoChinese=true;break;} } catch {}
      await delay(50);
    }
    if (!autoChinese) throw Error('Failure page did not automatically select browser Chinese');
    checks.push('failure page automatic browser language: ' + slug);
    for (const choice of ['zh','en']) {
      await evaluate(`document.querySelector('#language').value='${choice}';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}))`);
      if (!await evaluate(`document.documentElement.lang.startsWith('${choice}')&&getComputedStyle(document.querySelector('.case-copy[lang="${choice}"]')).display!=='none'&&getComputedStyle(document.querySelector('.case-copy[lang="${choice==='zh'?'en':'zh'}"]')).display==='none'`)) throw Error('Failure page locale incorrect');
      for (const width of [320,390,768,1440]) {
        await send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
        if (!await evaluate(`document.documentElement.scrollWidth<=innerWidth&&document.querySelector('.case-page').scrollWidth<=document.querySelector('.case-page').clientWidth`)) throw Error('Failure page overflow: '+slug+' '+choice+' '+width);
      }
    }
    if (!await evaluate(slug.includes('opus') ? `document.querySelector('.case-page').textContent.includes('128,000')&&document.querySelector('.case-page').textContent.includes('Response was truncated before completion')` : `!document.querySelector('.case-page').textContent.includes('128,000')&&document.querySelector('.case-page').textContent.includes('64,000')`)) throw Error('Failure evidence boundaries incorrect');
    if (!await evaluate(`document.querySelector('.case-sources a').href.startsWith('https://pi.dev/session/#')&&document.querySelector('.case-sources a:nth-child(2)').href.startsWith('https://gist.github.com/')&&document.querySelector('.case-page').textContent.includes('incomplete.max_output_tokens')`)) throw Error('Failure session sources missing');
    checks.push('bilingual failure evidence, public sources and four widths: ' + slug);
    await evaluate(`document.querySelector('.case-related').click()`);
    let artwork = false;
    for (let attempt=0;attempt<100;attempt++) {
      try { if (await evaluate(`document.querySelector('#detail-dialog')?.open&&document.querySelector('#detail-preview iframe.loaded')&&new URLSearchParams(location.search).get('run')===${JSON.stringify(slug.replace('-max','-xhigh'))}`)) {artwork=true;break;} } catch {}
      await delay(50);
    }
    if (!artwork) throw Error('Failure page did not link to xhigh artwork');
    checks.push('failure page to delivered xhigh artwork: ' + slug);
  }
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await reload(process.argv[2] || 'http://localhost:8765');
  await send('Input.dispatchMouseEvent', {type:'mouseMoved',x:0,y:0});
  for (const slug of ['claude-sonnet-5.5-xhigh','claude-opus-5.5-xhigh','claude-fable-5.1-xhigh','claude-fable-5.1-max']) {
    await evaluate(`document.querySelector('#reasoning').value='${slug.split('-').at(-1)}';document.querySelector('#reasoning').dispatchEvent(new Event('change',{bubbles:true}))`);
    const clip = await evaluate(`(async()=>{const f=document.querySelector('[data-slug="${slug}"] iframe');f.scrollIntoView({block:'center',behavior:'instant'});const start=performance.now();while(!f.classList.contains('loaded')){if(performance.now()-start>5000)throw Error('Claude artwork not ready');await new Promise(r=>setTimeout(r,30))}await f.contentDocument.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));if(![...f.contentDocument.querySelectorAll('svg')].every(s=>s.animationsPaused())||!f.contentDocument.getAnimations().every(a=>a.playState==='paused'))throw Error('New Claude has active animation');const r=f.getBoundingClientRect();return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:1}})()`);
    let before = await send('Page.captureScreenshot',{format:'png',clip});
    await delay(240);
    let after = await send('Page.captureScreenshot',{format:'png',clip});
    let changed = await evaluate(`(${pixelChanges.toString()})(${JSON.stringify(before.data)},${JSON.stringify(after.data)})`);
    if (changed>8) {
      before=after;await delay(400);after=await send('Page.captureScreenshot',{format:'png',clip});
      changed=await evaluate(`(${pixelChanges.toString()})(${JSON.stringify(before.data)},${JSON.stringify(after.data)})`);
    }
    if (changed>8) throw Error('New Claude artwork moves while paused: '+slug+' '+changed+' pixels');
    checks.push('new Claude paused pixels and all clocks: '+slug);
  }
  if (process.env.UI_SCREENSHOT_DIR) {
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1200,deviceScaleFactor:1,mobile:false});
    await reload(process.argv[2] || 'http://localhost:8765');
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:0});
    await evaluate(`document.querySelector('#language').value='zh';document.querySelector('#language').dispatchEvent(new Event('change',{bubbles:true}))`);
    await delay(300);
    await writeFile(join(process.env.UI_SCREENSHOT_DIR,'models-desktop.png'),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:1400,deviceScaleFactor:1,mobile:true});
    await delay(200);
    await writeFile(join(process.env.UI_SCREENSHOT_DIR,'models-mobile.png'),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:1000,deviceScaleFactor:1,mobile:true});
    await evaluate(`[...document.querySelectorAll('.card')].find(c=>JSON.parse(c.dataset.model)[1]==='Claude Sonnet 5.5').querySelector('[data-compare-model]').click()`);
    await delay(200);
    await writeFile(join(process.env.UI_SCREENSHOT_DIR,'levels-mobile.png'),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
  }
  console.log(`PASS · real Chrome · ${checks.length + localEvidenceChecks} interaction / locale / hover / layout checks`);
  }
} finally {
  socket?.close();
  if (browser.exitCode === null && !launchError) {
    const exited = once(browser, 'exit'); browser.kill(); await exited;
  }
  await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
}
