import type { AspectRatio, DurationSec, ReferenceImage } from '../providers/types.js';

/**
 * Turning one scene idea into a chain of shots that can be cut together.
 *
 * The hard part of a 30 second video is not the length, it is that shot 5 has
 * to look like it happened in the same room, to the same person, minutes after
 * shot 4. Two things carry that here:
 *
 * 1. every shot is told where it sits in the sequence and what the sequence as
 *    a whole is doing, so the model never treats a shot as a standalone clip;
 * 2. every shot after the first is given the previous shot's prompt and the
 *    previous shot's last frame, so identity, wardrobe, set and light continue
 *    instead of being re-invented.
 *
 * The beats are deliberately simple and ordered: a chain reads as one take only
 * if the action progresses, so the plan walks the idea from establishing to
 * exit rather than repeating the same action six times.
 */
export interface ShotPlanEntry {
  index: number;
  total: number;
  durationSec: DurationSec;
  /** What this shot must accomplish, in one line. */
  beat: string;
  /** One line of continuity instruction for the model. */
  continuity: string;
}

export interface ShotPlanInput {
  idea: string;
  aspectRatio: AspectRatio;
  totalSeconds: number;
  shotSeconds: DurationSec;
}

const BEATS: Array<{ beat: string; continuity: string }> = [
  {
    beat: 'establish the place and the subject: the widest, calmest framing of the sequence',
    continuity: 'open the sequence; nothing has happened yet',
  },
  {
    beat: 'the subject begins the action described in the idea',
    continuity: 'same room, same light, same wardrobe as the previous shot; continue without a jump in time',
  },
  {
    beat: 'the action develops: hands, tools and props doing the work',
    continuity: 'same room, same light, same wardrobe; the subject has not moved to a new place',
  },
  {
    beat: 'a closer beat on the detail that matters in the idea',
    continuity: 'same room, same light, same wardrobe; tighter framing of the same moment',
  },
  {
    beat: 'the subject turns toward the outcome of the action',
    continuity: 'same room, same light, same wardrobe; the action is nearly finished',
  },
  {
    beat: 'the sequence resolves: the subject completes the action and the shot settles',
    continuity: 'same room, same light, same wardrobe; close the sequence, do not start a new action',
  },
];

export function buildShotPlan(input: ShotPlanInput): ShotPlanEntry[] {
  const total = Math.floor(input.totalSeconds / input.shotSeconds);
  if (total < 2) throw new Error('a chain needs at least two shots');
  if (total * input.shotSeconds !== input.totalSeconds) {
    throw new Error(
      `${input.totalSeconds}s does not divide evenly into ${input.shotSeconds}s shots`,
    );
  }
  return Array.from({ length: total }, (_, i) => {
    const template = BEATS[Math.min(i, BEATS.length - 1)];
    return {
      index: i + 1,
      total,
      durationSec: input.shotSeconds,
      beat: template.beat,
      continuity: template.continuity,
    };
  });
}

/** The text that goes into the prompt of every shot in the chain. */
export function sequenceContext(input: {
  idea: string;
  plan: ShotPlanEntry[];
  shot: ShotPlanEntry;
  previousPrompt?: string;
  hasPreviousFrame: boolean;
}): string {
  const { plan, shot } = input;
  return [
    `SEQUENCE: shot ${shot.index} of ${shot.total} in a continuous ${plan.length * shot.durationSec} second piece.`,
    `SEQUENCE IDEA: ${input.idea}`,
    `THIS SHOT MUST: ${shot.beat}.`,
    `CONTINUITY: ${shot.continuity}.`,
    input.previousPrompt
      ? `PREVIOUS SHOT (must match exactly in character, wardrobe, set and light): ${input.previousPrompt}`
      : 'FIRST SHOT: set the look that the rest of the sequence must match.',
    input.hasPreviousFrame
      ? 'The previous shot\'s final frame is attached as the first frame reference. Start from it: same face, same clothing, same set, same light.'
      : 'No previous frame is attached, so match the written continuity description instead.',
    'Do not cut to a new location, do not change wardrobe, do not introduce new characters.',
  ].join('\n');
}

export interface ChainBase {
  /** The scene idea exactly as the user wrote it. */
  idea: string;
  characterBible: string;
  visualStyle: string;
  aspectRatio: AspectRatio;
  /** The project's character stills, sent with every shot. */
  referenceImages: ReferenceImage[];
}

/**
 * The enhancer input for one shot of a chain.
 *
 * Shots are built one at a time, in order, because shot N cannot be described
 * until shot N-1 has been: its prompt and its last frame are what hold the look
 * together. The caller walks the plan, keeps each shot's enhanced prompt and
 * last frame, and passes them into the next call.
 */
export function shotEnhancerInput(input: {
  base: ChainBase;
  plan: ShotPlanEntry[];
  shot: ShotPlanEntry;
  previous?: { prompt: string; frame: ReferenceImage };
}): {
  idea: string;
  characterBible: string;
  visualStyle: string;
  aspectRatio: AspectRatio;
  durationSec: DurationSec;
  referenceImages: ReferenceImage[];
} {
  const { base, plan, shot, previous } = input;
  const context = sequenceContext({
    idea: base.idea,
    plan,
    shot,
    previousPrompt: previous?.prompt,
    hasPreviousFrame: Boolean(previous?.frame),
  });
  return {
    idea: `${base.idea}\n\n${context}`,
    characterBible: base.characterBible,
    visualStyle: base.visualStyle,
    aspectRatio: base.aspectRatio,
    durationSec: shot.durationSec,
    referenceImages: previous?.frame
      ? [...base.referenceImages, previous.frame]
      : [...base.referenceImages],
  };
}
