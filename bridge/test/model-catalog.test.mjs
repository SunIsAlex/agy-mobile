import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSupportedEffortInCatalog,
  parseAcpModelsList,
  parseAgyModelsOutput,
  resolveCatalogModelQuery,
  resolveDynamicModelEffort,
} from '../model-catalog.mjs';
import { resolveAcpModelSelection } from '../v2/acp-client.mjs';

const REAL_AGY_MODELS_OUTPUT = [
  '\x1b[2KFetching available models...\r',
  'gemini-4-neon-high             Gemini 4 Neon (High)',
  'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
  'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
  'gemini-4-neon-low              Gemini 4 Neon (Low)',
  'gemini-4-carbon-medium         Gemini 4 Carbon (Medium)',
  'gemini-4-carbon-high           Gemini 4 Carbon (High)',
  'gemini-4-carbon-low            Gemini 4 Carbon (Low)',
  'gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)',
  'gemini-4-hydrogen-xhigh        Gemini 4 Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)',
  'gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)',
  'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
  'gemini-pro-orchestrator        Orchestrator (Carbon)',
  'gemini-pro-orchestrator-argon  Orchestrator (Argon)',
  'claude-opus-5-5-low            Claude Opus 5.5 (Low)',
  'claude-opus-5-5-medium         Claude Opus 5.5 (Medium)',
  'claude-opus-5-5-high           Claude Opus 5.5 (High)',
  'claude-sonnet-5-5-low          Claude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high         Claude Sonnet 5.5 (High)',
].join('\n');

test('parseAgyModelsOutput groups real agy models cleanly and preserves fixed-effort orchestrators', () => {
  const catalog = parseAgyModelsOutput(REAL_AGY_MODELS_OUTPUT);
  assert.equal(catalog.models.length, 8);
  assert.deepEqual(catalog.models.map((m) => m.id), [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-argon',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ]);

  const neon = catalog.models.find((m) => m.id === 'gemini-4-neon');
  assert.equal(neon.label, 'Gemini 4 Neon');
  assert.equal(neon.shortLabel, '4 Neon');
  assert.deepEqual(neon.efforts.map((e) => e.id), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(neon.defaultEffort, 'high');

  const carbon = catalog.models.find((m) => m.id === 'gemini-4-carbon');
  assert.deepEqual(carbon.efforts.map((e) => e.id), ['low', 'medium', 'high']);

  // Orchestrator (Carbon) has raw ID `gemini-pro-orchestrator`, so -neon / -argon stay separate fixed-effort models.
  for (const orchId of ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon']) {
    const orch = catalog.models.find((m) => m.id === orchId);
    assert.deepEqual(orch.efforts, []);
    assert.equal(orch.defaultEffort, null);
  }

  assert.deepEqual(catalog.efforts.map((e) => e.id), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(resolveCatalogModelQuery(catalog, 'neon'), 'gemini-4-neon');
  assert.equal(resolveCatalogModelQuery(catalog, 'orchestrator'), 'gemini-pro-orchestrator-neon');
  assert.equal(resolveCatalogModelQuery(catalog, 'Orchestrator (Carbon)'), 'gemini-pro-orchestrator');
});

test('dynamic discovery handles brand-new unhardcoded model families and effort levels', () => {
  const inventedCliOutput = [
    'gemini-5-quartz-low       Gemini 5 Quartz (Low)',
    'gemini-5-quartz-ultra     Gemini 5 Quartz (Ultra)',
    'nova-pro-standard         Nova Pro (Standard)',
    'nova-pro-turbo            Nova Pro (Turbo)',
    'sentinel-fixed            Sentinel Fixed',
  ].join('\n');

  const catalog = parseAgyModelsOutput(inventedCliOutput);
  assert.deepEqual(catalog.models.map((m) => m.id), ['gemini-5-quartz', 'nova-pro', 'sentinel-fixed']);

  const quartz = catalog.models.find((m) => m.id === 'gemini-5-quartz');
  assert.equal(quartz.label, 'Gemini 5 Quartz');
  assert.equal(quartz.shortLabel, '5 Quartz');
  assert.deepEqual(quartz.efforts.map((e) => e.id), ['low', 'ultra']);
  assert.equal(quartz.defaultEffort, 'low');

  const sentinel = catalog.models.find((m) => m.id === 'sentinel-fixed');
  assert.deepEqual(sentinel.efforts, []);

  assert.equal(isSupportedEffortInCatalog(catalog, 'ultra'), true);
  assert.equal(isSupportedEffortInCatalog(catalog, 'turbo'), true);
  assert.equal(isSupportedEffortInCatalog(catalog, 'bogus'), false);

  assert.deepEqual(
    resolveDynamicModelEffort(catalog, 'gemini-5-quartz', 'ultra', 'sub'),
    { model: 'gemini-5-quartz', effort: 'ultra' },
  );
  assert.deepEqual(
    resolveDynamicModelEffort(catalog, 'sentinel-fixed', 'ultra', 'sub'),
    { model: 'sentinel-fixed', effort: null },
  );
  assert.equal(resolveCatalogModelQuery(catalog, 'quartz'), 'gemini-5-quartz');
  assert.equal(resolveCatalogModelQuery(catalog, 'nova'), 'nova-pro');
});

test('resolveDynamicModelEffort clamps unsupported efforts cleanly per model', () => {
  const catalog = parseAgyModelsOutput(REAL_AGY_MODELS_OUTPUT);
  assert.deepEqual(
    resolveDynamicModelEffort(catalog, 'gemini-4-carbon', 'xhigh', 'sub'),
    { model: 'gemini-4-carbon', effort: 'high' },
  );
  assert.deepEqual(
    resolveDynamicModelEffort(catalog, 'gemini-4-neon', 'xhigh', 'sub'),
    { model: 'gemini-4-neon', effort: 'xhigh' },
  );
  // API spillover avoids xhigh on Hybrid/sub-backed catalog when high is supported.
  assert.deepEqual(
    resolveDynamicModelEffort({ ...catalog, provider: 'hybrid' }, 'gemini-4-hydrogen', 'xhigh', 'api'),
    { model: 'gemini-4-hydrogen', effort: 'high' },
  );
  assert.deepEqual(
    resolveDynamicModelEffort(catalog, 'gemini-pro-orchestrator', 'high', 'sub'),
    { model: 'gemini-pro-orchestrator', effort: null },
  );

  // ACP unlabelled fallback also groups single-effort entries whose effort ID is confirmed elsewhere.
  const acpCatalog = parseAcpModelsList([
    { modelId: 'alpha-1-low', name: 'alpha-1-low' },
    { modelId: 'alpha-1-high', name: 'alpha-1-high' },
    { modelId: 'beta-2-high', name: 'beta-2-high' },
  ]);
  assert.deepEqual(acpCatalog.models.map((m) => m.id), ['alpha-1', 'beta-2']);
});

test('Gemini Helium discovery and gemini-4-helium alias resolution work across CLI and ACP', () => {
  const heliumOutput = [
    'gemini-4-neon-high     Gemini Neon (High)',
    'gemini-4-neon-xhigh    Gemini Neon (XHigh)',
    'gemini-helium-high     Gemini Helium (High)',
    'gemini-helium-xhigh    Gemini Helium (XHigh)',
    'gemini-helium-medium   Gemini Helium (Medium)',
    'gemini-helium-low      Gemini Helium (Low)',
  ].join('\n');

  const catalog = parseAgyModelsOutput(heliumOutput);
  const helium = catalog.models.find((m) => m.id === 'gemini-helium');
  assert.ok(helium);
  assert.equal(helium.label, 'Gemini Helium');
  assert.equal(helium.shortLabel, 'Helium');
  assert.deepEqual(helium.efforts.map((e) => e.id), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(helium.defaultEffort, 'high');

  // Both canonical `gemini-helium` and alias `gemini-4-helium` / "gemini 4 helium" resolve cleanly.
  assert.equal(resolveCatalogModelQuery(catalog, 'helium'), 'gemini-helium');
  assert.equal(resolveCatalogModelQuery(catalog, 'gemini-helium'), 'gemini-helium');
  assert.equal(resolveCatalogModelQuery(catalog, 'gemini-4-helium'), 'gemini-helium');
  assert.equal(resolveCatalogModelQuery(catalog, 'gemini 4 helium'), 'gemini-helium');
  assert.equal(resolveCatalogModelQuery(catalog, 'gemini-4-helium-xhigh'), 'gemini-helium-xhigh');

  assert.deepEqual(
    resolveDynamicModelEffort(catalog, 'gemini-4-helium', 'xhigh', 'sub'),
    { model: 'gemini-helium', effort: 'xhigh' },
  );
  assert.deepEqual(
    resolveDynamicModelEffort(catalog, 'gemini-4-helium-low', null, 'sub'),
    { model: 'gemini-helium', effort: 'low' },
  );

  const acpAvail = [
    { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    { modelId: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
    { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
    { modelId: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
  ];
  assert.deepEqual(
    resolveAcpModelSelection(acpAvail, 'gemini-4-helium', 'xhigh', 'sub'),
    { modelId: 'gemini-helium-xhigh', thoughtLevel: 'xhigh' },
  );
  assert.deepEqual(
    resolveAcpModelSelection(acpAvail, 'gemini-helium', 'medium', 'sub'),
    { modelId: 'gemini-helium-medium', thoughtLevel: 'medium' },
  );
});
