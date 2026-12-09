import { config } from '../config.js';
import type { AspectRatio, DurationSec, ReferenceImage } from '../providers/types.js';

export interface PromptEnhancerInput {
  /** The scene idea exactly as the user wrote it (may be Arabic). */
  idea: string;
  /** The project's character bible text. */
  characterBible: string;
  /** The project's visual style. */
  visualStyle: string;
  aspectRatio: AspectRatio;
  durationSec: DurationSec;
  /** Character reference stills that will be sent to the engine. */
  referenceImages: ReferenceImage[];
}

export interface EnhancedPrompt {
  /** One English production prompt, ready for a video engine. */
  prompt: string;
  /** The same content split into named sections (debugging, UI, Phase 4 adapters). */
  sections: Record<string, string>;
  /** Reference stills carried alongside the prompt. */
  referenceImages: ReferenceImage[];
  /** Which enhancer produced this. */
  enhancer: string;
  /** True when the idea was not English and needs a translation pass (Phase 3). */
  translationPending: boolean;
}

export interface PromptEnhancer {
  readonly name: string;
  enhance(input: PromptEnhancerInput): Promise<EnhancedPrompt>;
}

const ARABIC = /[\u0600-\u06FF]/;

/**
 * RuleBasedPromptEnhancer
 * -----------------------
 * A real, deterministic enhancer that needs no API key and no budget.
 *
 * It does the job the engine needs: it merges the scene idea with the
 * project's character bible and visual style into one structured English
 * production prompt, fills in the craft vocabulary a video model responds to
 * (shot, camera movement, lighting, motion, negative prompt) and declares the
 * reference stills that must be sent with it.
 *
 * It cannot translate: with no LLM and no budget, an Arabic idea is carried
 * verbatim as the action line and flagged translationPending so Phase 3's
 * LLM enhancer can translate it. Everything else about the prompt is already
 * production-grade.
 */
export class RuleBasedPromptEnhancer implements PromptEnhancer {
  readonly name = 'rule-based-v1';

  async enhance(input: PromptEnhancerInput): Promise<EnhancedPrompt> {
    const idea = normalise(input.idea);
    const bible = normalise(input.characterBible);
    const style = normalise(input.visualStyle);

    const aspect = input.aspectRatio;
    const orientation = aspect === '9:16' ? 'vertical 9:16' : 'horizontal 16:9';
    const framing =
      aspect === '9:16'
        ? 'medium close-up, subject centred, headroom kept for captions, safe margins on both sides'
        : 'wide establishing framing with room for lateral movement, subject on a third';

    const shotLanguage = this.shotLanguage(idea, input.durationSec);
    const characterSection = this.characterSection(bible, input.referenceImages);
    const styleSection = this.styleSection(style);
    const negative = this.negativeSection(bible, style);

    const sections: Record<string, string> = {
      subject: characterSection,
      action: idea,
      style: styleSection,
      camera: shotLanguage.camera,
      lighting: shotLanguage.lighting,
      motion: shotLanguage.motion,
      format: `${orientation} video, ${input.durationSec} seconds, 24-30 fps, single continuous shot, no cuts`,
      references: input.referenceImages.length
        ? `${input.referenceImages.length} character reference still(s): ${input.referenceImages
            .map((r) => `${r.label} (${r.storagePath})`)
            .join('; ')}`
        : 'none supplied for this project',
      negative,
    };

    const prompt = [
      `PRODUCTION PROMPT (${orientation}, ${input.durationSec}s, single shot)`,
      `SUBJECT: ${characterSection}`,
      `ACTION: ${idea}`,
      `VISUAL STYLE: ${styleSection}`,
      `CAMERA: ${shotLanguage.camera}`,
      `FRAMING: ${framing}`,
      `LIGHTING: ${shotLanguage.lighting}`,
      `MOTION: ${shotLanguage.motion}`,
      `CHARACTER REFERENCES: ${sections.references}`,
      `FORMAT: ${sections.format}`,
      `NEGATIVE PROMPT: ${negative}`,
      'CONSISTENCY: keep the same face, hair, body proportions, clothing and colour palette as the character references across every shot.',
    ].join('\n');

    return {
      prompt,
      sections,
      referenceImages: input.referenceImages,
      enhancer: this.name,
      translationPending: ARABIC.test(idea),
    };
  }

  private characterSection(bible: string, refs: ReferenceImage[]): string {
    const parts: string[] = [];
    if (bible) parts.push(bible);
    if (refs.length) {
      parts.push(
        `Identity must match the attached reference stills (${refs
          .map((r) => r.label)
          .join(', ')}); do not reinterpret the face or outfit.`,
      );
    }
    if (!parts.length) {
      parts.push('the main subject described by the scene action, presented consistently shot to shot');
    }
    return parts.join(' ');
  }

  private styleSection(style: string): string {
    if (style) return style;
    return 'cinematic realism, natural colour grading, shallow depth of field, 35mm lens character';
  }

  private negativeSection(bible: string, style: string): string {
    const base = [
      'text overlays',
      'watermarks',
      'logos',
      'distorted hands',
      'extra limbs',
      'face morphing between frames',
      'identity drift',
      'warped background geometry',
      'low resolution',
      'compression artefacts',
      'flicker',
    ];
    const extra: string[] = [];
    if (!style) extra.push('cartoon or anime styling');
    if (!bible) extra.push('unrelated extra characters');
    return [...base, ...extra].join(', ');
  }

  /** Picks craft vocabulary from what the idea asks for, in a stable order. */
  private shotLanguage(idea: string, durationSec: DurationSec) {
    const lower = idea.toLowerCase();
    const wantsMotion = /(walk|run|dance|fly|drive|swim|ride|fight|turn|spin|jump|يتحرك|يركض|يرقص)/i.test(lower);
    const wantsCloseUp = /(close|face|eye|detail|zoom|وجه|قريب)/i.test(lower);
    const wantsWide = /(wide|landscape|street|city|room|scene|مشهد|شارع|مدينة)/i.test(lower);

    const camera = wantsCloseUp
      ? 'slow push-in on a 50mm lens, subject held in sharp focus, background gently separated'
      : wantsWide
        ? 'slow lateral dolly at eye level on a 35mm lens, steady gimbal move'
        : 'locked-off tripod shot with a very slow drift forward';

    const motion = wantsMotion
      ? `continuous, natural movement that fills the full ${durationSec} seconds without cuts, weight and momentum believable`
      : `subtle ambient motion only (breathing, hair, fabric, background life) sustained across the full ${durationSec} seconds`;

    const lighting = 'motivated practical lighting, soft key from camera left, gentle rim light, natural falloff, no harsh flash';

    return { camera, motion, lighting };
  }
}

function normalise(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}


/**
 * GeminiPromptEnhancer
 * --------------------
 * The Phase 3 enhancer: a real LLM turns the scene idea, the project's
 * character bible and its visual style into one English production prompt,
 * and translates an Arabic idea instead of carrying it verbatim.
 *
 * It is deliberately dumb about failure: any network error, timeout, non-200,
 * or response that is not the JSON it asked for throws, and the caller falls
 * back to the rule-based enhancer. A generation job must never fail because
 * the prompt layer had a bad minute.
 */
export interface GeminiEnhancerOptions {
  apiKey: string;
  model: string;
  timeoutMs?: number;
  /** Injected in tests so the enhancer can be exercised without a key. */
  fetchImpl?: typeof fetch;
  endpoint?: string;
}

interface GeminiSections {
  subject: string;
  action: string;
  camera: string;
  lighting: string;
  motion: string;
  style: string;
  negative: string;
}

export class GeminiPromptEnhancer implements PromptEnhancer {
  readonly name: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;

  constructor(options: GeminiEnhancerOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.name = `gemini:${options.model}`;
    this.timeoutMs = options.timeoutMs ?? 20000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.endpoint =
      options.endpoint ?? 'https://generativelanguage.googleapis.com/v1beta/models';
  }

  async enhance(input: PromptEnhancerInput): Promise<EnhancedPrompt> {
    const sections = await this.askModel(input);
    const orientation = input.aspectRatio === '9:16' ? 'vertical 9:16' : 'horizontal 16:9';
    const references = input.referenceImages.length
      ? `${input.referenceImages.length} character reference still(s): ${input.referenceImages
          .map((r) => `${r.label} (${r.storagePath})`)
          .join('; ')}`
      : 'none supplied for this project';

    const prompt = [
      `PRODUCTION PROMPT (${orientation}, ${input.durationSec}s, single shot)`,
      `SUBJECT: ${sections.subject}`,
      `ACTION: ${sections.action}`,
      `VISUAL STYLE: ${sections.style}`,
      `CAMERA: ${sections.camera}`,
      `LIGHTING: ${sections.lighting}`,
      `MOTION: ${sections.motion}`,
      `CHARACTER REFERENCES: ${references}`,
      `FORMAT: ${orientation} video, ${input.durationSec} seconds, 24-30 fps, single continuous shot, no cuts`,
      `NEGATIVE PROMPT: ${sections.negative}`,
      'CONSISTENCY: keep the same face, hair, body proportions, clothing and colour palette as the character references across every shot.',
    ].join('\n');

    return {
      prompt,
      sections: {
        subject: sections.subject,
        action: sections.action,
        style: sections.style,
        camera: sections.camera,
        lighting: sections.lighting,
        motion: sections.motion,
        format: `${orientation} video, ${input.durationSec} seconds, 24-30 fps, single continuous shot, no cuts`,
        references,
        negative: sections.negative,
      },
      referenceImages: input.referenceImages,
      enhancer: this.name,
      // The model translates as part of the job, so nothing is left pending.
      translationPending: false,
    };
  }

  private instruction(input: PromptEnhancerInput): string {
    const orientation = input.aspectRatio === '9:16' ? 'vertical 9:16' : 'horizontal 16:9';
    return [
      'You write production prompts for a text-to-video model.',
      'Return JSON only, with exactly these string keys: subject, action, camera, lighting, motion, style, negative.',
      'Write every value in English, even when the input is Arabic. Translate, do not transliterate.',
      'action must describe what physically happens in the shot, in one or two sentences, in the order it happens.',
      'subject must fold in the character bible so identity stays consistent; keep concrete details (age, hair, marks, clothing, props).',
      'camera: lens, framing and movement. lighting: motivated sources and quality. motion: what moves and at what pace.',
      'negative: a comma separated list of what must not appear.',
      'Do not add commentary, markdown or keys beyond the seven.',
      '',
      `Aspect ratio: ${orientation}. Duration: ${input.durationSec} seconds, one continuous shot.`,
      `Scene idea (may be Arabic): ${input.idea}`,
      `Character bible: ${input.characterBible || '(none supplied)'}`,
      `Visual style: ${input.visualStyle || '(none supplied)'}`,
      `Reference stills attached at generation time: ${input.referenceImages.map((r) => r.label).join(', ') || '(none)'}`,
    ].join('\n');
  }

  private async askModel(input: PromptEnhancerInput): Promise<GeminiSections> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(
        `${this.endpoint}/${encodeURIComponent(this.model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': this.apiKey,
          },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: this.instruction(input) }] }],
            generationConfig: { temperature: 0.4, responseMimeType: 'application/json' },
          }),
        },
      );
      if (!response.ok) {
        throw new Error(`enhancer http ${response.status}`);
      }
      const body = (await response.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      const parsed = JSON.parse(extractJson(text)) as Partial<GeminiSections>;
      const required: Array<keyof GeminiSections> = [
        'subject',
        'action',
        'camera',
        'lighting',
        'motion',
        'style',
        'negative',
      ];
      for (const key of required) {
        const value = parsed[key];
        if (typeof value !== 'string' || !value.trim()) {
          throw new Error(`enhancer response missing ${key}`);
        }
      }
      return parsed as GeminiSections;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Accepts a bare JSON object even when the model wraps it in prose or fences. */
function extractJson(text: string): string {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) throw new Error('enhancer response was not JSON');
  return text.slice(start, end + 1);
}

/**
 * Tries the LLM enhancer first and falls back to the rule-based one on any
 * failure, so a bad minute at the model provider never blocks a generation.
 */
export class FallbackPromptEnhancer implements PromptEnhancer {
  readonly name: string;
  constructor(
    private readonly primary: PromptEnhancer,
    private readonly fallback: PromptEnhancer,
  ) {
    this.name = `${primary.name}+fallback:${fallback.name}`;
  }

  async enhance(input: PromptEnhancerInput): Promise<EnhancedPrompt> {
    try {
      return await this.primary.enhance(input);
    } catch (error) {
      console.warn(
        `prompt enhancer fell back to ${this.fallback.name}:`,
        error instanceof Error ? error.message : error,
      );
      return this.fallback.enhance(input);
    }
  }
}

export interface EnhancerConfig {
  mode: 'rule' | 'llm';
  geminiApiKey?: string;
  geminiModel?: string;
  timeoutMs?: number;
}

/** Builds the enhancer the app runs with, from configuration only. */
export function createPromptEnhancer(config: EnhancerConfig): PromptEnhancer {
  const rule = new RuleBasedPromptEnhancer();
  if (config.mode !== 'llm') return rule;
  if (!config.geminiApiKey || !config.geminiModel) {
    console.warn(
      'PROMPT_ENHANCER=llm but GEMINI_API_KEY or GEMINI_MODEL is missing; using the rule-based enhancer',
    );
    return rule;
  }
  return new FallbackPromptEnhancer(
    new GeminiPromptEnhancer({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      timeoutMs: config.timeoutMs,
    }),
    rule,
  );
}

/**
 * The enhancer the app uses. Built from configuration so the LLM enhancer can
 * be switched on with an environment variable and no code change.
 */
export const enhancer: PromptEnhancer = createPromptEnhancer({
  mode: config.PROMPT_ENHANCER,
  geminiApiKey: config.GEMINI_API_KEY,
  geminiModel: config.GEMINI_MODEL,
  timeoutMs: config.GEMINI_TIMEOUT_MS,
});
