import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { JeopardyStack } from '../lib/jeopardy-stack';

// ── Helpers ──────────────────────────────────────────────────────────────────

function buildStack(enableQuickGame: boolean | string = false) {
  const app = new cdk.App({
    context: {
      // Stub the hosted zone lookup so synth works without live AWS credentials
      'hosted-zone:account=123456789012:domainName=allmon.digital:region=us-east-1': {
        Id: '/hostedzone/FAKEZONEID',
        Name: 'allmon.digital.',
      },
      enableQuickGame,
    },
  });
  return new JeopardyStack(app, 'TestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
    domainName: 'jeopardy.allmon.digital',
    hostedZoneName: 'allmon.digital',
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('JeopardyStack', () => {
  let template: Template;

  beforeAll(() => {
    template = Template.fromStack(buildStack());
  });

  test('creates three DynamoDB tables', () => {
    template.resourceCountIs('AWS::DynamoDB::GlobalTable', 3);
  });

  test('SetsTable has correct key schema', () => {
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TableName: 'JeopardySets',
      KeySchema: Match.arrayWith([
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ]),
    });
  });

  test('GamesTable has TTL and ConnIdIndex GSI', () => {
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TableName: 'JeopardyGames',
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({ IndexName: 'ConnIdIndex' }),
      ]),
    });

  });

  test('question bank supports expiry for browser usage history', () => {
    const tables = Object.values(template.findResources('AWS::DynamoDB::GlobalTable'));
    const bank = tables.find(table => table.DeletionPolicy === 'Retain' && !table.Properties.TableName);
    expect(bank?.Properties.TimeToLiveSpecification).toEqual({ AttributeName: 'ttl', Enabled: true });
  });

  test('creates Cognito User Pool', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'JeopardyHosts',
      AutoVerifiedAttributes: ['email'],
    });
  });

  test('creates application Lambda functions', () => {
    // 9 app Lambdas + 2 CDK custom resource Lambdas.
    template.resourceCountIs('AWS::Lambda::Function', 11);
  });

  test('schedules quick deadlines from the durable game stream', () => {
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TableName: 'JeopardyGames',
      StreamSpecification: { StreamViewType: 'NEW_AND_OLD_IMAGES' },
    });

    template.resourceCountIs('AWS::SQS::Queue', 3);
    template.resourceCountIs('AWS::Lambda::EventSourceMapping', 2);
    // Two quick-deadline alarms plus generation error and latency alarms.
    template.resourceCountIs('AWS::CloudWatch::Alarm', 4);
  });

  test('quick public HTTP endpoints are absent unless explicitly enabled', () => {
    const defaultRoutes = Object.values(template.findResources('AWS::ApiGatewayV2::Route'));
    expect(defaultRoutes.some(route => String(route.Properties.RouteKey).includes('/quick/rooms'))).toBe(false);
    const enabled = Template.fromStack(buildStack(true));
    enabled.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'POST /quick/rooms' });
    enabled.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'POST /quick/rooms/{roomCode}/players' });
    enabled.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'JeopardyWsConnect',
      Environment: { Variables: Match.objectLike({ QUICK_GAME_ENABLED: 'true' }) },
    });
  });

  test('accepts the CDK CLI context string for the quick-game gate', () => {
    const enabled = Template.fromStack(buildStack('true'));
    enabled.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'POST /quick/rooms' });
  });

  test('voiced host starts only from quick rooms leaving the lobby and keeps its key out of the template', () => {
    const enabled = Template.fromStack(buildStack(true));
    enabled.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'POST /quick/rooms/{roomCode}/host/reveal' });
    enabled.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FilterCriteria: { Filters: Match.arrayWith([Match.objectLike({ Pattern: Match.stringLikeRegexp('lobby') })]) },
    });
    enabled.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ ELEVENLABS_API_KEY_PARAMETER: '/jeopardy/elevenlabs-api-key' }) },
    });
    expect(JSON.stringify(enabled.toJSON())).not.toMatch(/sk_[A-Za-z0-9]{20,}/);
    expect(JSON.stringify(template.toJSON())).not.toContain('ELEVENLABS');
  });

  test('creates HTTP API', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Name: 'JeopardyHttpApi',
      ProtocolType: 'HTTP',
    });
  });

  test('requires Cognito authorization for editable full-board generation', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'POST /sets/{setId}/generate-board',
      AuthorizationType: 'JWT',
      AuthorizerId: Match.anyValue(),
    });
  });

  test('creates WebSocket API', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Name: 'JeopardyWsApi',
      ProtocolType: 'WEBSOCKET',
    });
  });

  test('creates CloudFront distribution with custom domain', () => {
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['jeopardy.allmon.digital'],
        DefaultRootObject: 'index.html',
      }),
    });
  });

  test('creates Route 53 alias record', () => {
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'jeopardy.allmon.digital.',
      Type: 'A',
    });
  });

  test('emits required stack outputs', () => {
    const outputs = template.findOutputs('*');
    const outputKeys = Object.keys(outputs);
    expect(outputKeys).toContain('SiteUrl');
    expect(outputKeys).toContain('HttpApiUrl');
    expect(outputKeys).toContain('WsApiUrl');
    expect(outputKeys).toContain('UserPoolId');
    expect(outputKeys).toContain('UserPoolClientId');
  });

  test('isolated test stack avoids fixed production names and public frontend resources', () => {
    const app = new cdk.App({ context: { enableQuickGame: true } });
    const isolated = Template.fromStack(new JeopardyStack(app, 'JeopardyIsolatedTestStack', {
      env: { account: '123456789012', region: 'us-east-1' },
      domainName: '', hostedZoneName: '', isolatedTest: true,
    }));
    isolated.resourceCountIs('AWS::DynamoDB::GlobalTable', 3);
    for (const table of Object.values(isolated.findResources('AWS::DynamoDB::GlobalTable'))) {
      expect(table.Properties.TableName).toBeUndefined();
    }
    for (const fn of Object.values(isolated.findResources('AWS::Lambda::Function'))) {
      expect(fn.Properties.FunctionName).toBeUndefined();
    }
    for (const pool of Object.values(isolated.findResources('AWS::Cognito::UserPool'))) {
      expect(pool.Properties.UserPoolName).toBeUndefined();
    }
    isolated.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      CallbackURLs: ['http://localhost:5173/'],
      LogoutURLs: ['http://localhost:5173/'],
    });
    isolated.resourceCountIs('AWS::Route53::RecordSet', 0);
    isolated.resourceCountIs('AWS::CertificateManager::Certificate', 0);
    isolated.resourceCountIs('AWS::CloudFront::Distribution', 0);
    // Only the private question-index bucket; no public frontend bucket.
    isolated.resourceCountIs('AWS::S3::Bucket', 1);
    isolated.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
      },
    });
    isolated.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'POST /quick/rooms' });
    isolated.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      ProtocolType: 'HTTP',
      CorsConfiguration: Match.objectLike({ AllowOrigins: ['http://localhost:5173', 'http://localhost:4173'] }),
    });
    const outputs = isolated.findOutputs('*');
    expect(Object.keys(outputs)).toEqual(expect.arrayContaining([
      'QuestionBankTableName', 'GamesTableName', 'SetsTableName', 'HttpApiUrl', 'WsApiUrl',
      'UserPoolId', 'UserPoolClientId',
    ]));
    expect(outputs.SiteUrl).toBeUndefined();
  });

  test('refuses to target the production stack name with isolated configuration', () => {
    const app = new cdk.App();
    expect(() => new JeopardyStack(app, 'JeopardyStack', {
      env: { account: '123456789012', region: 'us-east-1' },
      domainName: '', hostedZoneName: '', isolatedTest: true,
    })).toThrow('require the JeopardyIsolatedTestStack stack name');
  });
});
