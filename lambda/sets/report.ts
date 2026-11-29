import { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { REPORT_REASONS, ReportReason, reportQuestion } from '../question-bank/limits';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const EXCLUSION_THRESHOLD = 3;

function response(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

/** POST /questions/report { questionId, reason } — flags a bank question as bad. */
export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  const userId = event.requestContext.authorizer.jwt.claims.sub;
  if (typeof userId !== 'string') return response(400, { message: 'Invalid request.' });
  let body: unknown;
  try {
    body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body ?? '');
  } catch {
    return response(400, { message: 'Invalid request.' });
  }
  const { questionId, reason } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof questionId !== 'string' || !/^[a-f0-9]{64}$/.test(questionId) ||
      typeof reason !== 'string' || !REPORT_REASONS.includes(reason as ReportReason)) {
    return response(400, { message: 'Invalid report.' });
  }
  const result = await reportQuestion(db, process.env.QUESTION_BANK_TABLE!, {
    questionId, userId, reason: reason as ReportReason, threshold: EXCLUSION_THRESHOLD,
  });
  return response(200, { reported: true, duplicate: result.duplicate });
}
