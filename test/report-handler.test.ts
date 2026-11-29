const reportQuestion = jest.fn();
jest.mock('../lambda/question-bank/limits', () => ({
  ...jest.requireActual('../lambda/question-bank/limits'),
  reportQuestion: (...args: unknown[]) => reportQuestion(...args),
}));

import { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { handler } from '../lambda/sets/report';

const questionId = 'a'.repeat(64);

function event(body: unknown, sub: unknown = 'user-1') {
  return {
    body: JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: { sub } } } },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

beforeEach(() => {
  reportQuestion.mockReset().mockResolvedValue({ excluded: false, duplicate: true });
  process.env.QUESTION_BANK_TABLE = 'bank';
});

test('records a valid report for the caller without revealing exclusion status', async () => {
  const result = await handler(event({ questionId, reason: 'wrong-answer' }));
  expect(result).toMatchObject({ statusCode: 200 });
  expect(JSON.parse((result as { body: string }).body)).toEqual({ reported: true, duplicate: true });
  expect(reportQuestion).toHaveBeenCalledWith(expect.anything(), 'bank',
    { questionId, userId: 'user-1', reason: 'wrong-answer', threshold: 3 });
});

test.each([
  [{ questionId: 'not-hex', reason: 'wrong-answer' }],
  [{ questionId, reason: 'because' }],
  ['not json'],
])('rejects invalid input %#', async (body) => {
  const bad = event(body);
  if (body === 'not json') bad.body = '{';
  expect(await handler(bad)).toMatchObject({ statusCode: 400 });
  expect(reportQuestion).not.toHaveBeenCalled();
});
