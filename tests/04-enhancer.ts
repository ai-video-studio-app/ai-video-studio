/**
 * Phase 3 enhancer tests. No key, no network, no money: the model call is
 * replaced by an injected fetch, so what is under test is the request we build,
 * the parsing we do, and the fallback that protects a real generation job.
 */
import assert from 'node:assert/strict';
import {
  GeminiPromptEnhancer,
  FallbackPromptEnhancer,
  RuleBasedPromptEnhancer,
  createPromptEnhancer,
} from '../src/services/prompt-enhancer.js';
import type { PromptEnhancerInput } from '../src/services/prompt-enhancer.js';

const input: PromptEnhancerInput = {
  idea: 'يارا تحط الطبق على الرف الخشبي وتطلع برة الورشة.',
  characterBible: 'يارا، بنت ٢٨ سنة، شعر كيرلي بني محمر، نمش خفيف على الوش، مريلة مليانة طين.',
  visualStyle: 'ضوء طبيعي ناعم من الشباك، ألوان ترابية دافئة، عدسة 50mm، حبيبات فيلم خفيفة.',
  aspectRatio: '9:16',
  durationSec: 5,
  referenceImages: [
    { id: 'ref-1', label: 'يارا أمام الواجهة', storagePath: 'refs/1.jpg', mimeType: 'image/jpeg' },
  ],
};

const modelJson = {
  subject: 'Yara, 28, curly reddish-brown hair, faint freckles, clay-stained apron, pottery workshop',
  action: 'She sets a plate on the wooden shelf, then walks out of the workshop door.',
  camera: '50mm, medium close-up, slow push-in, steady',
  lighting: 'soft natural window light, warm earthy falloff',
  motion: 'continuous walking motion filling the full 5 seconds',
  style: 'cinematic realism, warm earthy palette, light film grain',
  negative: 'text, watermark, extra limbs, face morphing',
};

let calls = 0;
let lastRequest: { url: string; init: RequestInit } | null = null;

const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  calls += 1;
  lastRequest = { url: String(url), init: init ?? {} };
  return new Response(
    JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(modelJson) }] } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}) as unknown as typeof fetch;

const results: Array<[string, boolean, string]> = [];
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push([name, true, '']);
  } catch (error) {
    results.push([name, false, error instanceof Error ? error.message : String(error)]);
  }
}

await check('LLM enhancer builds the request it should', async () => {
  const enhancer = new GeminiPromptEnhancer({
    apiKey: 'test-key',
    model: 'test-model',
    fetchImpl: okFetch,
    endpoint: 'https://example.invalid/v1beta/models',
  });
  await enhancer.enhance(input);
  assert.equal(calls, 1, 'expected exactly one model call');
  assert.ok(lastRequest, 'no request captured');
  assert.equal(lastRequest!.url, 'https://example.invalid/v1beta/models/test-model:generateContent');
  const headers = lastRequest!.init.headers as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'test-key', 'api key must travel in the header, not the URL');
  assert.ok(!lastRequest!.url.includes('test-key'), 'api key must not appear in the URL');
  const body = JSON.parse(String(lastRequest!.init.body));
  const text = body.contents[0].parts[0].text as string;
  assert.ok(text.includes('يارا تحط الطبق'), 'the Arabic idea must reach the model');
  assert.ok(text.includes('بنت ٢٨ سنة'), 'the character bible must reach the model');
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
});

await check('LLM enhancer translates instead of leaving it pending', async () => {
  const enhancer = new GeminiPromptEnhancer({
    apiKey: 'k',
    model: 'test-model',
    fetchImpl: okFetch,
    endpoint: 'https://example.invalid/v1beta/models',
  });
  const out = await enhancer.enhance(input);
  assert.equal(out.translationPending, false, 'LLM output must not be flagged as untranslated');
  assert.equal(out.enhancer, 'gemini:test-model');
  assert.ok(out.prompt.includes('She sets a plate on the wooden shelf'), 'English action missing from prompt');
  assert.ok(out.prompt.includes('vertical 9:16, 5s'), 'format line missing');
  assert.ok(out.prompt.includes('NEGATIVE PROMPT:'), 'negative section missing');
  assert.ok(out.sections.subject.includes('Yara'), 'subject section missing');
  assert.equal(out.referenceImages.length, 1, 'reference stills must be carried through');
});

await check('a failed model call falls back to the rule-based prompt', async () => {
  const failing = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
  const enhancer = new FallbackPromptEnhancer(
    new GeminiPromptEnhancer({ apiKey: 'k', model: 'm', fetchImpl: failing, endpoint: 'https://example.invalid' }),
    new RuleBasedPromptEnhancer(),
  );
  const out = await enhancer.enhance(input);
  assert.equal(out.enhancer, 'rule-based-v1', 'fallback enhancer must answer');
  assert.equal(out.translationPending, true, 'rule-based output still flags the Arabic idea');
  assert.ok(out.prompt.includes('PRODUCTION PROMPT'), 'rule-based prompt must be complete');
});

await check('a malformed model response falls back too', async () => {
  const junk = (async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'sorry, no json here' }] } }] }), {
      status: 200,
    })) as unknown as typeof fetch;
  const enhancer = new FallbackPromptEnhancer(
    new GeminiPromptEnhancer({ apiKey: 'k', model: 'm', fetchImpl: junk, endpoint: 'https://example.invalid' }),
    new RuleBasedPromptEnhancer(),
  );
  const out = await enhancer.enhance(input);
  assert.equal(out.enhancer, 'rule-based-v1');
});

await check('llm mode without a key stays on the rule-based enhancer', async () => {
  const enhancer = createPromptEnhancer({ mode: 'llm' });
  assert.equal(enhancer.name, 'rule-based-v1', 'missing key must not produce a broken enhancer');
  const out = await enhancer.enhance(input);
  assert.ok(out.prompt.length > 100);
});

await check('rule mode never calls a model', async () => {
  const enhancer = createPromptEnhancer({ mode: 'rule' });
  assert.equal(enhancer.name, 'rule-based-v1');
});

let failed = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  -> ${detail}`}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
