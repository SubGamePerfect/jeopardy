import { randomInt } from 'crypto';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { S3IndexStore, TopicBank } from '../question-bank/topic-bank';
import { BedrockModelClient } from '../question-bank/bedrock';
import { QuestionValue, QUESTION_VALUES } from '../question-bank/selection';
import { applyQuickCalloutDone, applyQuickPlayerAction, QuickPlayerAction } from './quick-actions';
import { AnswerModel, bedrockAnswerModel, jevAnswerModel } from './answer-judge';
import { JEV_MODEL, jevFromEnvironment } from '../question-bank/jev';
import { cachingAnswerModel } from './answer-cache';
import { lookupQuickConnection } from './quick-connections';
import { quickGamePublicState } from './quick-game';
import { readQuickLobbyView } from './quick-lobby-view';
import { startQuickLobby } from './quick-start';
import { readQuickGameState } from './quick-sync';
import { QUICK_TIMING } from './quick-timing';

let cachedBank: TopicBank | undefined;
function topicBank(ddb: DynamoDBDocumentClient, bankTable: string): TopicBank {
  const modelId = process.env.ANSWER_JUDGE_MODEL_ID;
  // The board audit reuses the answer judge's text model; without it only deterministic checks run.
  cachedBank ??= new TopicBank(ddb, bankTable, new S3IndexStore(new S3Client({}), process.env.INDEX_BUCKET!), {
    ...(modelId ? {
      auditModel: new BedrockModelClient(new BedrockRuntimeClient({}), modelId, 'amazon.titan-embed-text-v2:0', jevFromEnvironment()),
    } : {}),
  });
  return cachedBank;
}

let cachedAnswerModel: AnswerModel | undefined;
function answerModel(ddb: DynamoDBDocumentClient, bankTable: string): AnswerModel | undefined {
  const modelId = process.env.ANSWER_JUDGE_MODEL_ID;
  if (!modelId) return undefined;
  if (!cachedAnswerModel) {
    const bedrock = bedrockAnswerModel(new BedrockRuntimeClient({}), modelId);
    const jev = jevFromEnvironment();
    cachedAnswerModel = jev
      ? cachingAnswerModel(ddb, bankTable, jevAnswerModel(jev, bedrock), `${JEV_MODEL} (fallback ${modelId})`)
      : cachingAnswerModel(ddb, bankTable, bedrock, modelId);
  }
  return cachedAnswerModel;
}

function isValue(value: unknown): value is QuestionValue {
  return QUESTION_VALUES.some(item => item === value);
}

export async function handleQuickTransportMessage(
  ddb: DynamoDBDocumentClient, gamesTable: string, bankTable: string,
  connectionId: string, body: string, clock: () => number = Date.now,
) {
  if (!gamesTable || !bankTable || typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > 2048) {
    throw new Error('Invalid quick game message');
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Invalid quick game message');
    throw error;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid quick game message');
  const message = value as Record<string, unknown>;
  const now = clock();
  const connection = await lookupQuickConnection(ddb, gamesTable, connectionId, now);
  if (!connection) throw new Error('Quick connection is unavailable');
  const roomCode = connection.roomCode;
  if (message.action === 'QUICK_SYNC') {
    if (typeof message.afterSequence !== 'number' || !Number.isSafeInteger(message.afterSequence) || message.afterSequence < 0) {
      throw new Error('Invalid quick game cursor');
    }
    const room = await ddb.send(new GetCommand({
      TableName: gamesTable, Key: { PK: `ROOM#${roomCode}`, SK: 'META' }, ConsistentRead: true,
    }));
    if (room.Item?.status === 'lobby') {
      return { action: 'QUICK_LOBBY', payload: await readQuickLobbyView(ddb, gamesTable, connectionId, now) };
    }
    return { action: 'QUICK_STATE', payload: await readQuickGameState(
      ddb, gamesTable, roomCode, { role: 'connection', connectionId }, message.afterSequence, now,
    ) };
  }
  if (message.action === 'QUICK_START') {
    if (connection.role !== 'display' || typeof message.capability !== 'string') {
      throw new Error('Display authorization required');
    }
    const started = await startQuickLobby(ddb, gamesTable, bankTable, topicBank(ddb, bankTable),
      roomCode, message.capability, QUICK_TIMING, clock, randomInt, connectionId);
    return { action: 'QUICK_STARTED', payload: {
      state: quickGamePublicState(started.session.game), revision: started.session.revision,
      deadline: started.session.deadline, repeatedParticipantHistory: started.repeatedParticipantHistory,
    } };
  }
  if (message.action === 'QUICK_CALLOUT_DONE') {
    if (connection.role !== 'display' || typeof message.categorySlug !== 'string' || !isValue(message.value)) {
      throw new Error('Invalid quick game action');
    }
    const result = await applyQuickCalloutDone(ddb, gamesTable, bankTable, roomCode, connectionId,
      message.categorySlug, message.value, QUICK_TIMING, clock);
    return { action: 'QUICK_ACTION_APPLIED', payload: { revision: result.revision } };
  }
  if (connection.role !== 'player') throw new Error('Player authorization required');
  let action: QuickPlayerAction;
  if (message.action === 'QUICK_SELECT' && typeof message.categorySlug === 'string' && isValue(message.value)) {
    action = { type: 'select', categorySlug: message.categorySlug, value: message.value };
  } else if (message.action === 'QUICK_BUZZ') {
    action = { type: 'buzz' };
  } else if (message.action === 'QUICK_ANSWER' && typeof message.answer === 'string') {
    action = { type: 'answer', answer: message.answer };
  } else {
    throw new Error('Invalid quick game action');
  }
  const result = await applyQuickPlayerAction(ddb, gamesTable, bankTable, roomCode, connectionId, action, QUICK_TIMING, clock,
    randomInt, action.type === 'answer' ? answerModel(ddb, bankTable) : undefined);
  return { action: 'QUICK_ACTION_APPLIED', payload: { revision: result.revision } };
}
