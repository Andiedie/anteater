"""Offline checks for official-only estimates, unknowns, and preserved source evidence."""
from copy import deepcopy
from pathlib import Path
import contextlib
import io
import json
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import pricing


def check_per_request_threshold(run, snapshot):
    source = {'kind': 'local', 'session_id': 'session-fixture',
              'session_sha256': 'a' * 64, 'export_sha256': 'b' * 64}
    totals = {'input': 280000, 'output': 300, 'cacheRead': 2000, 'cacheWrite': 0}
    first = {'response_id': 'resp-first', 'input': 140000, 'output': 100, 'cacheRead': 1000, 'cacheWrite': 0}
    second = {'response_id': 'resp-second', 'input': 140000, 'output': 200, 'cacheRead': 1000, 'cacheWrite': 0}
    candidate = {**run, 'source': source, 'metrics': {'tokens': totals, 'assistant_turns': 2}}
    assert pricing.display_price(candidate, snapshot)['reason'] == 'per_request_usage'
    reviewed = deepcopy(snapshot)
    reviewed['runs'][run['slug']] = {'source': source.copy(), 'request_usage': [first, second]}
    price = pricing.display_price(candidate, reviewed)
    assert price['basis'] == 'official' and price['amount_usd'] == .5632, price

    for requests in ([first], [first, {**second, 'response_id': first['response_id']}],
                     [first, {**second, 'output': 201}], [first, {**second, 'cacheWrite': False}],
                     [{**first, 'input': 271000, 'cacheRead': 2000}, {**second, 'input': 9000, 'cacheRead': 0}]):
        reviewed['runs'][run['slug']]['request_usage'] = requests
        assert pricing.display_price(candidate, reviewed)['amount_usd'] is None
    reviewed['runs'][run['slug']]['request_usage'] = [first, second]
    assert pricing.display_price({**candidate, 'source': {**source, 'export_sha256': 'c' * 64}}, reviewed)['reason'] == 'source_changed'
    reviewed['runs'][run['slug']]['source'].pop('export_sha256')
    assert pricing.display_price(candidate, reviewed)['amount_usd'] is None


def check():
    tokens = {'input': 1000, 'output': 200, 'cacheRead': 300, 'cacheWrite': 0, 'reasoning': 100}
    profile = {'vendor': 'OpenAI', 'source_kind': 'official', 'source': 'OpenAI',
               'source_url': 'https://platform.openai.com/pricing', 'aliases': ['native-test'],
               'rates_per_million': {'input': 2, 'output': 10, 'cacheRead': .1, 'cacheWrite': 2.5, 'reasoning': None},
               'input_threshold': 272000, 'cache_write_ttl_seconds': 1800}
    snapshot = {'schema_version': 2, 'as_of': '2026-10-22', 'currency': 'USD', 'models': {'gpt-test': profile}, 'runs': {}}
    run = {'slug': 'gpt-test-high', 'model_ids': ['gpt-test'], 'vendor': 'OpenAI',
           'metrics': {'tokens': tokens, 'cost_usd': 99, 'duration_seconds': 60},
           'source': {'session_sha256': 'verified'}, 'date': '2026-10-22T13:50:00Z'}
    baseline = deepcopy(run)
    price = pricing.display_price(run, snapshot)
    assert price['basis'] == 'official' and price['amount_usd'] == .00403
    assert price['checked_at'] == snapshot['as_of'] and run == baseline
    separately_reviewed = deepcopy(snapshot)
    separately_reviewed['models']['gpt-test']['source_checked_at'] = '2026-10-23'
    assert pricing.display_price(run, separately_reviewed)['checked_at'] == '2026-10-23'
    separately_reviewed['as_of'] = '2026-10-24'
    assert pricing.display_price(run, separately_reviewed)['checked_at'] == '2026-10-24'
    for amount in (None, 0, 99):
        candidate = {**run, 'metrics': {**run['metrics'], 'cost_usd': amount}}
        assert pricing.display_price(candidate, {})['amount_usd'] is None
        assert pricing.display_price(candidate, snapshot)['amount_usd'] == .00403
    assert pricing.display_price(run, {'schema_version': 1, 'runs': {run['slug']: profile}})['amount_usd'] is None
    third_party = deepcopy(snapshot); third_party['models']['gpt-test']['source_kind'] = 'aggregator'
    assert pricing.display_price(run, third_party)['amount_usd'] is None
    assert pricing.find_price({**run, 'model_ids': ['native-test']}, snapshot)['model_id'] == 'gpt-test'
    for changed in ({'model_ids': ['gpt-test-new']}, {'model_ids': ['gpt-test', 'gpt-other']}, {'vendor': 'Google'}):
        assert pricing.find_price({**run, **changed}, snapshot) is None
    for value in (None, -1, float('inf'), float('nan')):
        assert pricing.estimate({**tokens, 'input': value}, profile)[1] == 'missing_usage'
    assert pricing.estimate({**tokens, 'input': 272001}, profile)[1] == 'per_request_usage'
    assert pricing.estimate({**tokens, 'input': 271700}, profile)[0] is not None
    check_per_request_threshold(run, snapshot)
    assert pricing.estimate({**tokens, 'cacheWrite': 100}, profile)[1] == 'cache_write_duration'
    assert pricing.estimate({**tokens, 'cacheWrite': 100}, profile, 1800) == (.00428, None)
    assert pricing.estimate({**tokens, 'cacheWrite': 100}, profile, 43200)[1] == 'cache_write_duration'
    missing_cache = {**profile, 'rates_per_million': {**profile['rates_per_million'], 'cacheRead': None}}
    assert pricing.estimate(tokens, missing_cache)[1] == 'missing_cache_price'
    assert pricing.estimate({**tokens, 'cacheRead': 0}, missing_cache)[0] is not None
    separate_reasoning = {**profile, 'rates_per_million': {**profile['rates_per_million'], 'reasoning': 20}}
    assert pricing.estimate(tokens, separate_reasoning) == (.00503, None)
    assert pricing.estimate({**tokens, 'reasoning': 201}, separate_reasoning)[1] == 'missing_usage'
    assert pricing.estimate(tokens, {**profile, 'unavailable': True})[1] == 'not_found'
    reviewed = deepcopy(snapshot)
    reviewed['runs'][run['slug']] = {'source': {'session_sha256': 'verified'}, 'cache_write_ttl_seconds': 1800, 'tokens': tokens}
    stale = {**run, 'source': {'session_sha256': 'changed'}}
    assert pricing.display_price(stale, reviewed)['reason'] == 'source_changed'
    failure = {**run, 'outcome': 'no_artwork'}; failure.pop('metrics')
    assert pricing.display_price(failure, snapshot)['reason'] == 'missing_usage'
    assert pricing.display_price(failure, reviewed)['amount_usd'] == .00403 and 'metrics' not in failure
    assert pricing.off_peak(run)
    for stamp, duration, expected in [('2026-10-22T04:58:00Z', 240, True), ('2026-10-22T05:59:00Z', 120, False),
                                      ('2026-10-22T06:00:00Z', 0, False), ('2026-10-22T03:59:00Z', 120, False),
                                      ('2026-10-24T06:00:00Z', 3600, True), ('2026-10-25T23:59:00Z', 7200, False),
                                      ('2026-10-22T13:50:00+08:00', 60, True), ('2026-10-22', 60, False)]:
        candidate = {**run, 'date': stamp, 'metrics': {**run['metrics'], 'duration_seconds': duration}}
        assert pricing.off_peak(candidate) == expected, (stamp, duration)
    timed = deepcopy(snapshot); timed['models']['gpt-test']['off_peak_only'] = True
    assert pricing.display_price({**run, 'date': '2026-10-22T06:00:00Z'}, timed)['reason'] == 'conditional_price'
    frozen = deepcopy(snapshot)
    with contextlib.redirect_stdout(io.StringIO()):
        pricing.report([run], snapshot)
    assert snapshot == frozen
    actual = json.loads((Path(__file__).resolve().parents[1] / 'content/pricing.json').read_text())
    assert actual['schema_version'] == 2 and actual['as_of'] == '2026-12-03'
    kimi = actual['models'].get('kimi-k3.1-pro')
    assert kimi is not None, 'Kimi K3.1 Pro needs an official price profile'
    assert kimi['source_url'] == 'https://platform.kimi.ai/docs/pricing/chat'
    assert kimi['rates_per_million'] == {'input': 2, 'output': 10, 'cacheRead': .2, 'cacheWrite': 2, 'reasoning': None}
    assert kimi['cache_write_ttl_seconds'] == 300
    content = Path(__file__).resolve().parents[1] / 'content'
    for level, expected in [('low', .0286652), ('high', .03891404), ('max', .19607884)]:
        recorded = json.loads((content / f'glm-5.4-{level}' / 'run.json').read_text())
        quote = pricing.display_price(recorded, actual)
        assert quote['basis'] == 'official' and quote['model_id'] == 'glm-5.4'
        assert quote['amount_usd'] == expected and quote['checked_at'] == actual['as_of']
        assert recorded['metrics']['tokens']['cacheWrite'] == 0
    for level, expected in [('low', .0836388), ('high', .0704588), ('max', .3687824)]:
        recorded = json.loads((content / f'kimi-k3.1-pro-{level}' / 'run.json').read_text())
        estimated = pricing.display_price(recorded, actual)
        assert estimated['amount_usd'] == expected and estimated['basis'] == 'official'
        assert estimated['checked_at'] == actual['as_of']
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    assert pricing.find_price({**recorded, 'model_ids': ['kimi-k3.1-pro']}, actual)['model_id'] == 'kimi-k3.1-pro'
    assert pricing.find_price({**recorded, 'model_ids': ['moonshotai/kimi-k3.1-pro-highspeed']}, actual) is None
    assert pricing.find_price({**recorded, 'model_ids': ['moonshotai/kimi-k3']}, actual)['rates_per_million']['input'] == 3
    cache_write = {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 100}
    assert pricing.estimate(cache_write, kimi)[1] == 'cache_write_duration'
    assert pricing.estimate(cache_write, kimi, 300) == (.0002, None)
    assert pricing.estimate(cache_write, kimi, 3600)[1] == 'cache_write_duration'
    minimax = actual['models']['minimax-m3.1-flash']
    assert minimax['source_url'] == 'https://platform.minimax.io/docs/pricing/overview'
    assert minimax['rates_per_million'] == {'input': .15, 'output': .6, 'cacheRead': .015, 'cacheWrite': None, 'reasoning': None}
    assert pricing.estimate(tokens, minimax) == (.0002745, None)
    assert pricing.estimate({**tokens, 'reasoning': None}, minimax) == (.0002745, None)
    assert pricing.estimate({**tokens, 'cacheWrite': 100}, minimax)[1] == 'missing_cache_price'
    for identifier in ('minimax-m3.1-flash', 'minimax/minimax-m3.1-flash', 'MiniMax-M3.1-Flash'):
        assert pricing.find_price({'model_ids': [identifier], 'vendor': 'MiniMax'}, actual)['model_id'] == 'minimax-m3.1-flash'
    assert pricing.find_price({'model_ids': ['minimax/minimax-m3.1'], 'vendor': 'MiniMax'}, actual) is None
    assert pricing.find_price({'model_ids': ['minimax/minimax-m3'], 'vendor': 'MiniMax'}, actual)['rates_per_million']['input'] == .3
    terra = actual['models'].get('gpt-6.1-terra')
    assert terra is not None, 'GPT-6.1 Terra needs an official price profile'
    assert terra['source_url'] == 'https://platform.openai.com/docs/models/gpt-6.1-terra'
    assert terra['rates_per_million'] == {'input': 1, 'output': 5, 'cacheRead': .05, 'cacheWrite': 1.25, 'reasoning': None}
    assert terra['input_threshold'] == 272000 and terra['cache_write_ttl_seconds'] == 1800
    for level, expected in [('low', .01556), ('medium', .017582), ('high', .017512), ('xhigh', .023161), ('max', .1559598)]:
        recorded = json.loads((content / f'gpt-6.1-terra-{level}' / 'run.json').read_text())
        estimated = pricing.display_price(recorded, actual)
        assert estimated['amount_usd'] == expected and estimated['basis'] == 'official'
        assert estimated['checked_at'] == actual['as_of']
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        candidate['metrics']['tokens']['reasoning'] = None
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    assert pricing.estimate(cache_write, terra)[1] == 'cache_write_duration'
    assert pricing.estimate(cache_write, terra, 1800) == (.000125, None)
    assert pricing.estimate(cache_write, terra, 43200)[1] == 'cache_write_duration'
    assert pricing.estimate({**tokens, 'input': 272001}, terra)[1] == 'per_request_usage'
    assert pricing.find_price({**recorded, 'model_ids': ['gpt-6.1-terra-unreviewed']}, actual) is None
    assert pricing.find_price({**recorded, 'model_ids': ['gpt-5.6-terra']}, actual)['rates_per_million']['output'] == 12
    hy4 = actual['models']['hy4']
    assert hy4['source_url'] == 'https://www.tencentcloud.com/document/product/1300/78937'
    assert hy4['rates_per_million'] == {'input': .417, 'output': 1.2505, 'cacheRead': .021, 'cacheWrite': None, 'reasoning': None}
    assert all('2026-12-31 23:59:59' in note for note in hy4['rate_note'].values())
    for level, expected in [('off', .0117715595), ('high', .077454915)]:
        recorded = json.loads((content / f'hy4-{level}' / 'run.json').read_text())
        assert recorded['name'] == 'Hy4'
        estimated = pricing.display_price(recorded, actual)
        assert estimated['basis'] == 'official' and estimated['amount_usd'] == expected
        assert estimated['checked_at'] == actual['as_of']
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        candidate['metrics']['tokens']['reasoning'] = None
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    for identifier in ('hy4', 'tencent/hy4'):
        assert pricing.find_price({'model_ids': [identifier], 'vendor': 'Tencent'}, actual)['model_id'] == 'hy4'
    assert pricing.find_price({'model_ids': ['tencent/hy4'], 'vendor': 'Other'}, actual) is None
    flash = actual['models']['hy4-flash']
    assert flash['rates_per_million'] == {'input': .035, 'output': .1405, 'cacheRead': .0015, 'cacheWrite': None, 'reasoning': None}
    assert flash['source_url'] == 'https://www.tencentcloud.com/document/product/1300/78937'
    assert pricing.find_price({'model_ids': ['tencent/hy4-flash'], 'vendor': 'Tencent'}, actual)['model_id'] == 'hy4-flash'
    assert pricing.find_price({'model_ids': ['tencent/hy4-flash-unreviewed'], 'vendor': 'Tencent'}, actual) is None
    assert pricing.estimate(cache_write, flash)[1] == 'missing_cache_price'
    for level, expected in [('off', .0008309335), ('low', .0007750355), ('high', .001671042)]:
        recorded = json.loads((content / f'hy4-flash-{level}' / 'run.json').read_text())
        quoted = pricing.display_price(recorded, actual)
        assert quoted['amount_usd'] == expected and quoted['basis'] == 'official'
        assert '2026-11-30 12:00:00' in quoted['conditions'][0]['description']['zh']
        assert quoted['conditions'][0]['alternatives'][0]['amount_usd'] == expected * 2
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    qwen4 = actual['models']['qwen4-max']
    assert qwen4['region'] == 'Singapore' and qwen4['deployment_scope'] == 'International'
    assert qwen4['rates_per_million'] == {'input': 1.5, 'output': 4.5, 'cacheRead': .075, 'cacheWrite': 1.875, 'reasoning': None}
    assert qwen4['cache_write_ttl_seconds'] == 300
    assert pricing.estimate(cache_write, qwen4)[1] == 'cache_write_duration'
    assert pricing.estimate(cache_write, qwen4, 300) == (.0001875, None)
    for level, expected in [('off', .0285495), ('low', .0432825), ('high', .041181), ('xhigh', .1428564)]:
        recorded = json.loads((content / f'qwen4-max-{level}' / 'run.json').read_text())
        quoted = pricing.display_price(recorded, actual)
        assert quoted['amount_usd'] == expected and quoted['basis'] == 'official'
        assert not quoted.get('assumption_label') and not quoted['conditions']
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    assert pricing.find_price({'model_ids': ['tencent/hy4-preview'], 'vendor': 'Tencent'}, actual)['rates_per_million']['input'] == .834
    assert pricing.estimate(cache_write, hy4)[1] == 'missing_cache_price'
    fable = actual['models']['claude-fable-5-2']
    assert fable['rates_per_million'] == {'input': 8, 'output': 40, 'cacheRead': .2, 'cacheWrite': 10, 'reasoning': None}
    assert fable['cache_write_ttl_seconds'] == 300
    for level, expected in [('low', .1645652), ('medium', .1740554), ('high', 1.850488),
                            ('xhigh', 2.579522), ('max', 2.65253)]:
        recorded = json.loads((content / f'claude-fable-5.2-{level}' / 'run.json').read_text())
        assert pricing.display_price(recorded, actual)['amount_usd'] == expected
        candidate = deepcopy(recorded)
        candidate['source']['session_sha256'] = 'changed'
        assert pricing.display_price(candidate, actual)['reason'] == 'source_changed'
    hydrogen = actual['models']['gemini-4-hydrogen']
    assert hydrogen['rates_per_million'] == {'input': 1.5, 'output': 7.5, 'cacheRead': .075, 'cacheWrite': None, 'reasoning': None}
    assert hydrogen['input_threshold'] is None and hydrogen['conditions'] == []
    for level, expected in [('low', .0454545), ('medium', .10962), ('high', .26833395)]:
        recorded = json.loads((content / f'gemini-4-hydrogen-{level}' / 'run.json').read_text())
        assert 'output_budget_per_request' not in recorded
        quoted = pricing.display_price(recorded, actual)
        assert quoted['amount_usd'] == expected and quoted['conditions'] == []
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    helium = actual['models'].get('gemini-helium')
    assert helium is not None, 'Gemini Helium needs an official price profile'
    assert helium['vendor'] == 'Google' and helium['source_url'] == 'https://aistudio.google.com/docs/pricing#gemini-helium'
    assert helium['rates_per_million'] == {'input': 1.5, 'output': 7.5, 'cacheRead': .075, 'cacheWrite': None, 'reasoning': None}
    assert helium['input_threshold'] is None and helium['conditions'] == []
    assert helium['source_checked_at'] == '2026-12-19'
    for level, expected in [('minimal', .057738), ('low', .058536), ('medium', .172173075),
                            ('high', .4452333), ('xhigh', .59507385)]:
        recorded = json.loads((content / f'gemini-helium-{level}' / 'run.json').read_text())
        quoted = pricing.display_price(recorded, actual)
        assert quoted['basis'] == 'official' and quoted['checked_at'] == '2026-12-19'
        assert quoted['amount_usd'] == expected and not quoted['conditions']
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    for key, rates, expected in (
        ('claude-opus-5-6', {'input': 4, 'output': 20, 'cacheRead': .2, 'cacheWrite': 8.0, 'reasoning': None},
         [('low', .3478106), ('medium', .4346956), ('high', .5712186), ('xhigh', 1.0328088), ('max', 2.5854112)]),
        ('claude-sonnet-5-6', {'input': 2, 'output': 10, 'cacheRead': .1, 'cacheWrite': 4.0, 'reasoning': None},
         [('low', .0803582), ('medium', .0826697), ('high', .1669291), ('xhigh', .675578), ('max', 1.1078042)]),
    ):
        profile = actual['models'].get(key)
        assert profile is not None, f'{key} needs an official price profile'
        assert profile['vendor'] == 'Anthropic' and profile['source_url'] == 'https://platform.claude.com/docs/en/about-claude/pricing'
        assert profile['rates_per_million'] == rates
        assert profile['cache_write_ttl_seconds'] == 3600 and profile['input_threshold'] is None and profile['source_checked_at'] == '2026-12-22'
        prefix = key.replace('5-6', '5.6')
        for level, amount in expected:
            recorded = json.loads((content / f'{prefix}-{level}' / 'run.json').read_text())
            quoted = pricing.display_price(recorded, actual)
            assert quoted['basis'] == 'official' and quoted['checked_at'] == '2026-12-22'
            assert quoted['amount_usd'] == amount and not quoted['conditions'], (key, level, quoted)
            candidate = deepcopy(recorded)
            if recorded.get('outcome') == 'no_artwork':
                continue
            candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
            assert pricing.display_price(candidate, actual)['amount_usd'] == amount
        assert pricing.find_price({'model_ids': [f'magpie-dmit/claude/{key}'], 'vendor': 'Anthropic'}, actual)['model_id'] == key
    assert pricing.find_price({'model_ids': ['claude-opus-5-6-preview'], 'vendor': 'Anthropic'}, actual) is None
    kimi32 = actual['models'].get('kimi-k3.2-flash')
    assert kimi32 is not None, 'Kimi K3.2 Flash needs an official price profile'
    assert kimi32['vendor'] == 'Moonshot AI' and kimi32['source_url'] == 'https://platform.kimi.ai/docs/pricing/chat'
    assert kimi32['rates_per_million'] == {'input': .30, 'output': 1.20, 'cacheRead': .006, 'cacheWrite': .30, 'reasoning': None}
    assert kimi32['cache_write_ttl_seconds'] == 300 and kimi32['input_threshold'] is None and kimi32['source_checked_at'] == '2026-12-24'
    for level, amount in (('low', .005711244), ('high', .016387944), ('max', .119211348)):
        recorded = json.loads((content / f'kimi-k3.2-flash-{level}' / 'run.json').read_text())
        quoted = pricing.display_price(recorded, actual)
        assert quoted['basis'] == 'official' and quoted['checked_at'] == '2026-12-24'
        assert quoted['amount_usd'] == amount and not quoted['conditions'], (level, quoted)
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == amount
    for identifier in ('kimi-k3.2-flash', 'moonshotai/kimi-k3.2-flash', 'opencode-go/kimi-k3.2-flash', 'mag/opencode-go/kimi-k3.2-flash'):
        assert pricing.find_price({'model_ids': [identifier], 'vendor': 'Moonshot AI'}, actual)['model_id'] == 'kimi-k3.2-flash'
    assert pricing.find_price({'model_ids': ['kimi-k3.2-flash-preview'], 'vendor': 'Moonshot AI'}, actual) is None
    hy41 = actual['models'].get('hy4.1-flash')
    assert hy41 is not None, 'Hy4.1 flash needs an official price profile'
    assert hy41['vendor'] == 'Tencent' and hy41['source_url'] == 'https://www.tencentcloud.com/document/product/1300/78937'
    assert hy41['rates_per_million'] == {'input': .07, 'output': .281, 'cacheRead': .003, 'cacheWrite': None, 'reasoning': None}
    assert hy41['source_checked_at'] == '2026-12-24' and hy41['region'] == 'Singapore' and not hy41.get('conditions')
    for level, amount in (('off', .001652226), ('high', .004700623)):
        recorded = json.loads((content / f'hy4.1-flash-{level}' / 'run.json').read_text())
        quoted = pricing.display_price(recorded, actual)
        assert quoted['basis'] == 'official' and quoted['checked_at'] == '2026-12-24'
        assert quoted['amount_usd'] == amount and not quoted['conditions'], (level, quoted)
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == amount
    for identifier in ('tencent/hy4.1-flash', 'opencode-go/hy4-flash', 'mag/opencode-go/hy4-flash'):
        assert pricing.find_price({'model_ids': [identifier], 'vendor': 'Tencent'}, actual)['model_id'] == 'hy4.1-flash'
    assert pricing.find_price({'model_ids': ['hy4-flash'], 'vendor': 'Tencent'}, actual)['model_id'] == 'hy4-flash'
    assert pricing.estimate(cache_write, hy41)[1] == 'missing_cache_price'
    for identifier in ('gemini-helium', 'google/gemini-helium'):
        assert pricing.find_price({'model_ids': [identifier], 'vendor': 'Google'}, actual)['model_id'] == 'gemini-helium'
    assert pricing.find_price({'model_ids': ['google/gemini-helium-preview'], 'vendor': 'Google'}, actual) is None
    truncated = json.loads((content / 'gemini-4-hydrogen-xhigh' / 'run.json').read_text())
    assert 'metrics' not in truncated and 'output_budget_per_request' not in truncated
    assert truncated['failure']['status'] == 'Output truncated'
    quoted = pricing.display_price(truncated, actual)
    assert quoted['amount_usd'] == .4932765 and quoted['basis'] == 'official'
    assert actual['runs'][truncated['slug']]['tokens'] == {
        'input': 1171, 'output': 65536, 'cacheRead': 0, 'cacheWrite': 0,
        'reasoning': 54201, 'totalTokens': 66707}
    changed_source = deepcopy(truncated)
    changed_source['source']['session_sha256'] = 'changed'
    assert pricing.display_price(changed_source, actual)['reason'] == 'source_changed'
    unreviewed = deepcopy(actual)
    del unreviewed['runs'][truncated['slug']]
    assert pricing.display_price(truncated, unreviewed)['reason'] == 'missing_usage'
    incomplete = deepcopy(actual)
    del incomplete['runs'][truncated['slug']]['tokens']['input']
    assert pricing.display_price(truncated, incomplete)['reason'] == 'missing_usage'
    carbon = actual['models']['gemini-4-carbon']
    assert carbon['rates_per_million'] == {'input': 2, 'output': 10, 'cacheRead': .1, 'cacheWrite': None, 'reasoning': None}
    for level, expected in [('low', .193564), ('medium', .755517)]:
        recorded = json.loads((content / f'gemini-4-carbon-{level}' / 'run.json').read_text())
        quoted = pricing.display_price(recorded, actual)
        assert quoted['amount_usd'] == expected and quoted['conditions']
        candidate = deepcopy(recorded)
        candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
        assert pricing.display_price(candidate, actual)['amount_usd'] == expected
    completed = json.loads((content / 'gemini-4-carbon-high' / 'run.json').read_text())
    assert completed.get('outcome') != 'no_artwork' and 'output_budget_per_request' not in completed
    assert completed['follow_up_count'] == 1 and completed['metrics']['assistant_turns'] == 12
    quoted = pricing.display_price(completed, actual)
    assert quoted['amount_usd'] == 1.3761022 and quoted['basis'] == 'official' and quoted['conditions']
    muse_levels = ('minimal', 'low', 'medium', 'high', 'xhigh', 'max')
    muse_cases = {
        'muse-ember': ((.1, .5, .004), (.002195664, .0033921, .004583792, .00372216, .005858104, .003982228)),
        'muse-wonder': ((4, 20, .2), (.090796, .2169808, .3934968, .255772, .2544776, .4426736)),
        'muse-spark-1.3': ((1.25, 4.25, .15), (.0184142, .02290185, .03235615, .0803309, .0720049, .05818675)),
    }
    for model, (rates, amounts) in muse_cases.items():
        profile_id = model if model == 'muse-spark-1.3' else model + '-1.0'
        profile = actual['models'].get(profile_id)
        assert profile is not None, f'{model} needs its own reviewed official tariff'
        assert profile['vendor'] == 'Meta' and profile['source_url'] == 'https://dev.meta.ai/docs/pricing-rate-limits'
        assert tuple(profile['rates_per_million'][key] for key in ('input', 'output', 'cacheRead')) == rates
        assert profile['rates_per_million']['cacheWrite'] is None
        assert pricing.estimate(cache_write, profile)[1] == 'missing_cache_price'
        for level, expected in zip(muse_levels, amounts):
            recorded = json.loads((content / f'{model}-{level}' / 'run.json').read_text())
            assert 'output_budget_per_request' not in recorded
            quoted = pricing.display_price(recorded, actual)
            assert quoted['basis'] == 'official' and quoted['amount_usd'] == expected, (model, level, quoted)
            assert quoted['checked_at'] == actual['as_of'] and not quoted['conditions']
            assert not quoted.get('assumption_label')
            candidate = deepcopy(recorded)
            candidate['metrics'].update(cost_usd=999, recorded_cost_usd=999)
            assert pricing.display_price(candidate, actual)['amount_usd'] == expected
        for identifier in (profile_id, 'meta/' + model, 'openrouter/meta/' + model):
            assert pricing.find_price({'model_ids': [identifier], 'vendor': 'Meta'}, actual)['model_id'] == profile_id
        assert pricing.find_price({'model_ids': ['meta/' + model + '-contributor'], 'vendor': 'Meta'}, actual) is None
        assert pricing.find_price({'model_ids': ['meta/' + model], 'vendor': 'Other'}, actual) is None
    ember = actual['models']['muse-ember-1.0']
    assert ember['input_threshold'] == 200000
    assert pricing.estimate({**tokens, 'input': 199700}, ember)[0] is not None
    assert pricing.estimate({**tokens, 'input': 199701}, ember)[1] == 'per_request_usage'
    missing_svg_estimates = []
    for path in sorted(content.glob('*/run.json')):
        recorded = json.loads(path.read_text())
        if recorded.get('outcome') != 'no_artwork' and pricing.display_price(recorded, actual)['amount_usd'] is None:
            missing_svg_estimates.append(recorded['slug'])
    assert not missing_svg_estimates, f'Every delivered SVG needs a reviewed current or historical estimate: {missing_svg_estimates}'
    identifiers = set()
    for model_id, quote in actual['models'].items():
        assert quote['source_kind'] == 'official' and quote['source_url'].startswith('https://')
        assert not any(host in quote['source_url'] for host in ('gpt.ge', 'models.dev', 'openrouter', 'litellm'))
        for identifier in (model_id, *quote.get('aliases', [])):
            pair = (quote['vendor'], identifier)
            assert pair not in identifiers; identifiers.add(pair)
        if not quote.get('unavailable'):
            assert all(pricing.rate(quote['rates_per_million'][key]) is not None for key in ('input', 'output'))
    print('PASS · official-only pricing, exact IDs, cache TTLs, tiers, reasoning, off-peak bounds, pinned evidence and no raw-cost fallback')


if __name__ == '__main__':
    check()
