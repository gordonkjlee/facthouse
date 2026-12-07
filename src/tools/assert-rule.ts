/**
 * How a client should use a fact's `assert_as`. One definition, shared by
 * every tool description that returns facts (search_knowledge, get_entity,
 * get_context) and by the session-start briefing's legend, so the two can
 * never say different things about the same mark.
 */
export const ASSERT_AS_RULE =
  `state means say it plainly; hedge means present it as something you were ` +
  `told or believe ("I think…"); ask means check with the user before relying ` +
  `on it, once per conversation, then report their answer with check_fact.`;

/**
 * How a client should use a fact's `conflict_with`. One definition, shared
 * by the tool descriptions that return facts and by the briefing's legend.
 */
export const CONFLICT_WITH_RULE =
  `conflict_with means the store holds this fact and another side by side ` +
  `and does not know which applies; a side the user has not confirmed is ` +
  `at most hedge until the pair is settled. Do not raise it unprompted. ` +
  `When you are about to rely on either, ask the user once which holds, or ` +
  `whether each holds in its own situation, then report each answer with ` +
  `check_fact. recorded_in, ` +
  `recorded_on (the day the store recorded it, not the day it was said), ` +
  `said_by and seen_with (things mentioned in the other fact's conversation ` +
  `and not in this one's, with how many facts from that conversation ` +
  `mention each) are hints about what separates the two, not findings.`;

/** The briefing's one-line key for its conflict lines: the same rule, short. */
export const BRIEFING_CONFLICT_LEGEND =
  `A line with "vs" is an open conflict: the store holds both statements ` +
  `and does not know which applies. Do not open with it. When you are about ` +
  `to rely on either, ask once which holds, or whether each holds in its ` +
  `own situation, then report each answer with check_fact.`;

/**
 * How a client should read a fact the user said holds only in a stated
 * situation. One definition, shared by the tool descriptions that return
 * facts.
 */
export const APPLIES_WHEN_RULE =
  `A fact whose content ends "(applies: …)" holds only in the situation the ` +
  `user stated, also given as applies_when; rely on it only where that ` +
  `situation fits what you are doing.`;
