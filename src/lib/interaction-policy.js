const INTERACTION_ANSWER_KINDS = Object.freeze({
  question: 'text',
  choice: 'choice',
  tool_approval: 'decision',
  permission_approval: 'decision',
  recovery_decision: 'decision',
});

export function interactionAnswerKind(kind) {
  const answerKind = INTERACTION_ANSWER_KINDS[kind];
  if (answerKind === undefined) {
    const error = new TypeError(`unsupported interaction kind: ${String(kind)}`);
    error.code = 'unsupported_capability';
    throw error;
  }
  return answerKind;
}
