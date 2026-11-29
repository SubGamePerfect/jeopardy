import { QuestionValue } from '../question-bank/selection';

export interface EventEnvelope {
  version: 1;
  eventId: string;
  roomCode: string;
  sequence: number;
  occurredAt: string;
}

export interface ClueReference {
  questionId: string;
  questionRevision?: string;
  category: string;
  value: QuestionValue;
}

export type GameEventPayload =
  | { type: 'game_started' }
  | { type: 'clue_selected'; clue: ClueReference; playerName: string }
  | { type: 'clue_presented'; clue: ClueReference; clueText: string }
  | { type: 'player_buzzed'; clue: ClueReference; playerName: string }
  | { type: 'answer_incorrect'; clue: ClueReference; playerName: string }
  | { type: 'answer_correct'; clue: ClueReference; playerName: string; answer: string }
  | { type: 'answer_timeout'; clue: ClueReference }
  | { type: 'answer_revealed'; clue: ClueReference; answer: string }
  | { type: 'scores_updated'; scores: Record<string, number> }
  | { type: 'chooser_selected'; playerName: string }
  | { type: 'game_ended'; scores: Record<string, number> };

export type GameEvent = EventEnvelope & GameEventPayload;

function clueReference(clue: ClueReference): ClueReference {
  return { questionId: clue.questionId, ...(clue.questionRevision === undefined ? {} : { questionRevision: clue.questionRevision }),
    category: clue.category, value: clue.value };
}

export function createPublicGameEvent(envelope: EventEnvelope, payload: GameEventPayload): GameEvent {
  if (envelope.version !== 1 || !envelope.eventId || !envelope.roomCode ||
      !Number.isSafeInteger(envelope.sequence) || envelope.sequence < 1 ||
      !Number.isFinite(Date.parse(envelope.occurredAt))) {
    throw new Error('Invalid game event envelope');
  }
  const header: EventEnvelope = {
    version: 1, eventId: envelope.eventId, roomCode: envelope.roomCode,
    sequence: envelope.sequence, occurredAt: envelope.occurredAt,
  };
  switch (payload.type) {
    case 'game_started':
      return { ...header, type: payload.type };
    case 'clue_selected':
    case 'player_buzzed':
    case 'answer_incorrect':
      return { ...header, type: payload.type, clue: clueReference(payload.clue), playerName: payload.playerName };
    case 'clue_presented':
      return { ...header, type: payload.type, clue: clueReference(payload.clue), clueText: payload.clueText };
    case 'answer_correct':
      return { ...header, type: payload.type, clue: clueReference(payload.clue), playerName: payload.playerName, answer: payload.answer };
    case 'answer_timeout':
      return { ...header, type: payload.type, clue: clueReference(payload.clue) };
    case 'answer_revealed':
      return { ...header, type: payload.type, clue: clueReference(payload.clue), answer: payload.answer };
    case 'scores_updated':
    case 'game_ended':
      return { ...header, type: payload.type, scores: { ...payload.scores } };
    case 'chooser_selected':
      return { ...header, type: payload.type, playerName: payload.playerName };
    default:
      throw new Error('Unsupported game event type');
  }
}
