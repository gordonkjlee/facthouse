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
